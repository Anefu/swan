// One playbook run: drives the body in the engine, answers its calls (recorded, so a resume replays
// them), keeps its state, limits and timeline, and survives restarts through files on disk.
//
// Resuming: a run that hasn't checkpointed replays its whole record and continues exactly where it
// was. A run that has checkpointed starts its body again from the top with the saved state, after
// any wait it was in (docs/design/playbooks.md, "Decisions while building").

import type { Decision, RunDetail, RunIteration, RunStatus, RunStep, RunStepKind, RunSummary } from "@ph/shared";
import { errMsg, log, nowIso, randomId, truncateMiddle } from "../util.js";
import { Engine, FatalError, HostError, stableHash, type EngineResult } from "./engine.js";
import type { Playbook } from "./source.js";
import { durationMs, parseFields, SpecError, showDuration, withDefaults, zodRecord, type Field, type Spec } from "./spec.js";
import type { RunFiles, RecordEntry, SavedState } from "./store.js";

export type Approval = "always" | "when-present" | "never";

/** An error that is probably temporary (network, 5xx, an expired sign-in): the run pauses instead of failing. */
export class TemporaryError extends Error {}

export interface CommandRequest {
  line: string;
  approval?: Approval;
  approvalTimeoutMs?: number;
  timeoutMs?: number;
  whenAway: "deny" | "proceed";
  unattended: boolean;
  signal: AbortSignal;
  /** Called once the command is cleared to run (after any approval): from here it may have had effects. */
  started: () => void;
}
export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
  itemId?: string;
}

export interface AgentRequest {
  prompt: string;
  sees: unknown;
  output: Record<string, Field>;
  tools?: string[];
  model?: string;
  maxTurns: number;
  timeMs?: number;
  unattended: boolean;
  signal: AbortSignal;
  /** Checked against the shape; returns what is wrong, or null. The agent gets one retry. */
  validate: (v: unknown) => string | null;
  /** Spend left before a limit stops the step, checked between turns. */
  overBudget: () => string | null;
}
export interface AgentResult {
  value: unknown;
  turns: number;
  itemId?: string;
}

export interface SuggestRequest {
  title: string;
  detail?: string;
  kind: string;
  key: string;
  actions: { id: string; label: string }[];
}

/** What a run needs from Swan; tests give it fakes. */
export interface RunEnv {
  command(r: CommandRequest): Promise<CommandResult>;
  agent(r: AgentRequest): Promise<AgentResult>;
  approve(r: { question: string; timeoutMs?: number; signal: AbortSignal }): Promise<boolean>;
  notify(text: string): Promise<void>;
  suggest(r: SuggestRequest): Promise<string>;
  decisions(): Promise<Decision[]>;
  /** These answers were read by steps that will run again: decisions() returns them once more. */
  redeliver?(suggestionIds: string[]): Promise<void>;
  playbook(name: string, inputs: Record<string, unknown>, signal: AbortSignal): Promise<{ status: RunStatus; value?: unknown; reason?: string }>;
  /** Model spend of this run: over the last 7 days and in total (null: some of it has no price). */
  spend(): { week: number | null; total: number | null };
  now(): number;
  /** A durable wait (sleep): resolves at `t`, at once when it's past; rejects when the signal aborts. */
  wait(t: number, signal: AbortSignal): Promise<void>;
  /** A deadline: resolves at `t` unless the signal aborts first (in tests only when time passes it). */
  timer(t: number, signal: AbortSignal): Promise<void>;
  plan?(steps: RunStep[]): void;
}

export interface RunHooks {
  changed(r: RunSummary): void;
  stepsChanged(): void;
  /** A newer approved version of this playbook, picked up at the next checkpoint. */
  latest(): Promise<Playbook | null>;
  /** The playbook version with this hash (the run is pinned to it). */
  version(hash: string): Promise<Playbook>;
}

const DEFAULT_TIME = 7 * 86_400_000;
const DEFAULT_ITERATIONS = 10_000;
const DEFAULT_TURNS = 500;
const DEFAULT_AGENT_TURNS = 60;
const MAX_CALLS_PER_SEGMENT = 5_000; // a record longer than this needs checkpoint()
const CALLS_AFTER_LIMIT = 20; // a body that keeps calling after a limit is stopped
const ITERATIONS_KEPT = 200;
const OUTPUT_KEPT = 1_000_000; // stdout a step can return, and the record keeps

export function limitsOf(pb: Playbook): RunSummary["limits"] {
  const l = pb.meta.limits;
  return {
    timeMs: l.time !== undefined ? durationMs(l.time) : DEFAULT_TIME,
    iterations: l.iterations ?? DEFAULT_ITERATIONS,
    turns: l.turns ?? DEFAULT_TURNS,
    ...(l.usd !== undefined ? { usd: l.usd } : {}),
    ...(l.usdPerWeek !== undefined ? { usdPerWeek: l.usdPerWeek } : {}),
  };
}

/**
 * `${}` values as single shell words. Plain words stay as they are (readable, and permission rules
 * match them); anything else is single-quoted, a quote inside written as '"'"' (no backslashes, so
 * Swan can still split the line). Arrays become one word per element.
 */
export function shellWord(v: unknown): string {
  if (v === null || (typeof v === "object" && v !== null && "__undefined" in v)) throw new HostError("PlaybookError", "A ${} value in run`…` is null or undefined.");
  if (Array.isArray(v)) return v.map(shellWord).join(" ");
  const s = typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v);
  if (s === "") return "''";
  if (/^[A-Za-z0-9_/.,:=@%+^-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'"'"'`)}'`;
}

export function commandLine(strings: string[], values: unknown[]): string {
  let s = strings[0] ?? "";
  values.forEach((v, i) => (s += shellWord(v) + (strings[i + 1] ?? "")));
  return s.trim();
}

const oneLine = (s: string, n = 160) => truncateMiddle(s.replace(/\s+/g, " ").trim(), n);

/** What identifies a call in the record: replay must make the same call at the same place. */
function callKey(kind: string, args: unknown): string {
  if (kind === "run") {
    const a = args as { strings: string[]; values: unknown[] };
    return stableHash({ kind, line: commandLine(a.strings, a.values) });
  }
  if (kind === "now" || kind === "decisions") return kind;
  if (kind === "sleep") {
    const a = args as { ms?: number; until?: string };
    return stableHash({ kind, ms: a.ms, until: a.until });
  }
  if (kind === "checkpoint") return "checkpoint";
  return stableHash({ kind, args });
}

const ACTION_LABELS: Record<string, string> = { accept: "Accept", dismiss: "Dismiss", close: "Close", apply: "Apply" };
function actionsOf(raw: unknown): { id: string; label: string }[] {
  const list = Array.isArray(raw) ? raw : ["accept", "dismiss"];
  const out = list.slice(0, 4).map((a) => {
    if (typeof a === "string") return { id: a, label: ACTION_LABELS[a] ?? a.charAt(0).toUpperCase() + a.slice(1).replace(/[-_]/g, " ") };
    const o = a as { id?: unknown; label?: unknown };
    if (typeof o?.id !== "string") throw new HostError("PlaybookError", "suggest(): each action is a string or { id, label }");
    return { id: o.id, label: typeof o.label === "string" ? o.label : o.id };
  });
  if (!out.length) throw new HostError("PlaybookError", "suggest(): give at least one action");
  return out;
}

class Restart extends Error {
  constructor(readonly pb: Playbook) {
    super("restart with a new version");
  }
}

export class PlaybookRun {
  summary: RunSummary;
  private pb!: Playbook;
  private state: Record<string, unknown> = {};
  private stateFields: Record<string, Field> = {};
  private saved: SavedState | null = null;
  private record: RecordEntry[] = [];
  private seq = 0;
  private iterations: RunIteration[] = [];
  private engine: Engine | null = null;
  private abort = new AbortController();
  private stopping = false;
  private ending: string | null = null;
  private limitHit: string | null = null;
  private callsAfterLimit = 0;
  private resumeGate: { promise: Promise<void>; resolve: () => void } | null = null;
  private wakeEarly: (() => void) | null = null;
  private wakeOnAnswer = false; // in a sleep() (not an until()): an answer ends it
  private unreadAnswer = false; // answered while the run was busy: its next sleep() ends at once
  private accepted = false; // acting on a suggestion the user accepted: until the next decisions() or checkpoint()
  private pendingWake: { t: number; onAnswer: boolean } | null = null; // a checkpointed run resumed in a wait: finish it first
  private done: Promise<void> | null = null;
  private turnsUsed = 0;
  /** True while the record is being fed back: nothing is shown or executed again. */
  replaying = false;
  private detached = false;

  constructor(
    summary: RunSummary,
    private files: RunFiles,
    private env: RunEnv,
    private hooks: RunHooks,
  ) {
    this.summary = summary;
    this.turnsUsed = summary.turnsUsed ?? 0;
  }

  get id() {
    return this.summary.id;
  }

  get live() {
    return ["queued", "running", "sleeping", "waiting", "paused"].includes(this.summary.status);
  }

  /** The detail for the run's page (the host session's items come from the caller). */
  detail(): Omit<RunDetail, "items" | "approvals"> {
    return { run: this.summary, iterations: this.iterations, state: this.saved || Object.keys(this.state).length ? this.state : null, stateEdits: this.saved?.edits ?? [] };
  }

  private set(patch: Partial<RunSummary>) {
    if (this.detached) return;
    this.summary = { ...this.summary, ...patch, updatedAt: nowIso() };
    void this.files.saveSummary(this.summary);
    this.hooks.changed(this.summary);
  }

  // ---------- lifecycle ----------

  /** Start (or resume after a restart) and run to the end. Resolves when the run has ended or is left waiting in memory. */
  start(): Promise<void> {
    this.done ??= this.drive().catch((e) => {
      log.error("playbooks", `${this.id}: ${errMsg(e)}`);
      this.finish("failed", `Swan failed running it: ${errMsg(e)}`);
    });
    return this.done;
  }

  private async load() {
    this.pb = await this.hooks.version(this.summary.hash);
    this.stateFields = this.pb.state;
    this.iterations = await this.files.loadIterations();
    this.saved = await this.files.loadState();
    this.record = await this.files.loadRecord();
    this.state = this.saved ? this.saved.state : withDefaults(this.stateFields, {}, "state");
    if (this.saved && this.saved.hash !== this.pb.hash) this.pb = await this.hooks.version(this.saved.hash);
    if (this.saved?.n) {
      // Restart from the top after a checkpoint; a wait it was in still counts.
      const last = this.record.at(-1);
      if (last?.kind === "sleep" && !last.done && last.wakeAt) this.pendingWake = { t: Date.parse(last.wakeAt), onAnswer: !(last.input as { until?: string } | undefined)?.until };
      // Answers read since that checkpoint go back first: the steps acting on them may not have finished.
      const read = this.record.filter((e) => e.kind === "decisions" && e.done).flatMap((e) => (e.result as Decision[] | undefined) ?? []);
      if (read.length) await this.env.redeliver?.(read.map((d) => d.suggestion));
      this.record = [];
      await this.files.resetRecord();
    }
    if (!this.iterations.length) this.iterations.push({ n: this.saved?.n ?? 0, startedAt: nowIso(), summary: "", steps: [] });
  }

  private async drive() {
    await this.load();
    for (;;) {
      if (this.stopping) return this.finish("stopped", "Stopped by you");
      if (this.pendingWake !== null) {
        const { t, onAnswer } = this.pendingWake;
        this.pendingWake = null;
        await this.sleepUntil(t, onAnswer).catch((e) => {
          if (!(e instanceof HostError)) throw e;
        });
        if (this.stopping) return this.finish("stopped", "Stopped by you");
      }
      this.set({ status: "running", statusDetail: undefined, wakeAt: undefined });
      this.seq = 0;
      this.accepted = false;
      this.replaying = this.record.length > 0;
      this.engine = await Engine.create((k, a) => this.call(k, a), (t) => this.logLine(t));
      let r: EngineResult;
      try {
        r = await this.engine.run(this.pb.body, { inputs: this.summary.inputs, state: this.state, meta: this.pb.meta });
      } catch (e) {
        if (e instanceof Restart) {
          this.pb = e.pb;
          this.set({ hash: e.pb.hash });
          continue;
        }
        if (this.stopping) return this.finish("stopped", "Stopped by you");
        if (e instanceof FatalError) return this.finish("failed", e.message);
        throw e;
      } finally {
        this.engine.dispose();
        this.engine = null;
      }
      if (this.stopping) return this.finish("stopped", "Stopped by you");
      if (r.ended || this.ending !== null) return this.finish("done", r.ended?.reason ?? this.ending ?? "", r.ended?.reason ?? this.ending);
      if (r.ok) return this.finish("done", r.value === null || r.value === undefined ? "Finished" : oneLine(typeof r.value === "string" ? r.value : JSON.stringify(r.value), 200), r.value);
      const where = r.error?.line ? ` (line ${r.error.line})` : "";
      return this.finish("failed", `${r.error?.name && r.error.name !== "Error" ? `${r.error.name}: ` : ""}${r.error?.message ?? "failed"}${where}`);
    }
  }

  private finish(status: RunStatus, detail: string, result?: unknown) {
    const cur = this.iterations.at(-1);
    if (cur && !cur.endedAt) {
      cur.endedAt = nowIso();
      if (!cur.summary) cur.summary = this.summarize(cur, status === "done" ? detail : undefined);
    }
    if (status === "failed") this.addStep("error", detail, undefined, "error");
    void this.files.saveIterations(this.iterations);
    this.set({ status, statusDetail: detail || undefined, endedAt: nowIso(), wakeAt: undefined, ...(result !== undefined ? { result } : {}) });
    this.env.plan?.(cur?.steps ?? []);
    this.hooks.stepsChanged();
  }

  pause() {
    if (!this.live || this.summary.status === "paused") return;
    this.resumeGate ??= gate();
    this.set({ status: "paused", statusDetail: "Paused by you" });
  }

  /** Resume a paused run; Resume after a temporary error retries the step. */
  resume() {
    if (this.summary.status !== "paused") return;
    const g = this.resumeGate;
    this.resumeGate = null;
    this.set({ status: this.wakeEarly ? "sleeping" : "running", statusDetail: undefined });
    g?.resolve();
  }

  /** A sleeping run wakes now ("Run now" on its page). */
  wake() {
    this.wakeEarly?.();
  }

  /**
   * The user answered one of its suggestions: a run that reads answers wakes to act on it. Each answer
   * ends at most one sleep, so a body that skips decisions() on some rounds can't spin.
   */
  answered() {
    if (!this.pb || !/\bdecisions\s*\(/.test(this.pb.body)) return;
    if (this.wakeEarly && this.wakeOnAnswer) this.wakeEarly();
    else this.unreadAnswer = true;
  }

  stop() {
    if (!this.live) return;
    this.stopping = true;
    this.abort.abort();
    this.resumeGate?.resolve();
    this.engine?.kill(new FatalError("Stopped by you"));
    if (this.summary.status === "queued" || !this.done) this.finish("stopped", "Stopped by you");
  }

  /** Swan exits: leave the run as it is on disk (it resumes on the next start). */
  detach() {
    this.detached = true;
    this.files.freeze();
    this.abort.abort();
    this.engine?.kill(new FatalError("Swan stopped"));
  }

  /** The user edited the state on the run's page: saved, recorded, used from the next iteration. */
  async editState(next: Record<string, unknown>) {
    const r = zodRecord(this.stateFields).safeParse(next);
    if (!r.success) throw new Error(`state: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    Object.keys(this.state).forEach((k) => delete this.state[k]);
    Object.assign(this.state, r.data);
    this.saved = { n: this.saved?.n ?? 0, state: r.data, at: nowIso(), hash: this.summary.hash, edits: [...(this.saved?.edits ?? []), { at: nowIso(), by: "user" }] };
    await this.files.saveState(this.saved);
    // The body sees it at once; after a restart it starts from this state.
    this.engine?.replaceState(r.data);
    this.addStep("log", "You edited the state", JSON.stringify(r.data), "done");
    this.hooks.stepsChanged();
  }

  // ---------- the timeline ----------

  private addStep(kind: RunStepKind, label: string, detail?: string, status: RunStep["status"] = "running"): RunStep {
    const cur = this.iterations.at(-1)!;
    const step: RunStep = { id: randomId("st_", 4), kind, label: oneLine(label, 300), ...(detail ? { detail: truncateMiddle(detail, 4000) } : {}), status, at: nowIso() };
    cur.steps.push(step);
    if (cur.steps.length > 400) cur.steps.splice(0, cur.steps.length - 400);
    this.stepsChanged(cur);
    return step;
  }

  private endStep(step: RunStep, status: RunStep["status"], detail?: string, patch: Partial<RunStep> = {}) {
    Object.assign(step, { status, durationMs: Date.now() - Date.parse(step.at), ...patch }, detail !== undefined ? { detail: truncateMiddle(detail, 4000) } : {});
    this.stepsChanged(this.iterations.at(-1)!);
  }

  private stepsChanged(cur: RunIteration) {
    void this.files.saveIterations(this.iterations);
    this.env.plan?.(cur.steps);
    this.hooks.stepsChanged();
  }

  private logLine(text: string) {
    if (!this.replaying) this.addStep("log", text, undefined, "done");
  }

  private summarize(it: RunIteration, ending?: string): string {
    const s = it.steps;
    const sug = s.filter((x) => x.kind === "suggest").at(-1);
    if (sug) return `Suggested: ${sug.label}`;
    const note = s.filter((x) => x.kind === "notify").at(-1);
    if (note) return note.label;
    if (ending) return ending;
    const ag = s.filter((x) => x.kind === "agent").at(-1);
    if (ag) {
      // An answer's own words, when it has some.
      let said: unknown;
      try {
        const v = JSON.parse(ag.detail ?? "") as Record<string, unknown>;
        said = ["summary", "text", "reason", "kind"].map((k) => v?.[k]).find((x) => typeof x === "string" && x);
      } catch {
        said = undefined;
      }
      return `Agent: ${oneLine(String(said ?? ag.label), 120)}`;
    }
    return s.some((x) => x.status === "error") ? "Something failed" : "Nothing new";
  }

  // ---------- calls from the body ----------

  private async call(kind: string, args: unknown): Promise<unknown> {
    if (this.stopping) throw new HostError("StopError", "The run was stopped.");
    if (this.ending !== null) throw new HostError("PlaybookError", "The run has ended (end() was called).");
    if (this.limitHit) {
      if (++this.callsAfterLimit > CALLS_AFTER_LIMIT) throw new FatalError(this.limitHit);
      throw new HostError("LimitError", this.limitHit);
    }
    const seq = this.seq++;
    const key = callKey(kind, args);
    const rec = this.record[seq];
    if (rec) {
      if (rec.kind !== kind || rec.key !== key) throw new FatalError(`On resume the playbook made a different call at step ${seq + 1} (recorded ${rec.kind}, now ${kind}); it can't continue from its record.`);
      if (rec.done) {
        if (seq === this.record.length - 1) this.replaying = false;
        if (kind === "decisions") this.noteAccepted(rec.result);
        if (rec.error) throw new HostError(rec.error.name as HostError["kind"], rec.error.message, rec.error.extra);
        return rec.result;
      }
      this.replaying = false;
      return this.resumeEntry(rec, args);
    }
    this.replaying = false;
    if (seq >= MAX_CALLS_PER_SEGMENT) return this.hitLimit(`${MAX_CALLS_PER_SEGMENT} calls without a checkpoint(): a long-running loop needs checkpoint() in each iteration.`);
    const over = this.overLimit();
    if (over) return this.hitLimit(over);
    const entry: RecordEntry = { seq, kind, key, at: nowIso(), done: false };
    if (kind !== "now" && kind !== "decisions") entry.input = kind === "run" ? { line: commandLine((args as { strings: string[] }).strings, (args as { values: unknown[] }).values) } : args;
    this.record.push(entry);
    await this.files.appendRecord(entry);
    return this.execute(entry, args);
  }

  private async hitLimit(msg: string): Promise<never> {
    this.limitHit = msg;
    this.addStep("error", `Limit reached: ${msg}`, undefined, "error");
    throw new HostError("LimitError", msg);
  }

  private overLimit(): string | null {
    const l = this.summary.limits;
    if (this.env.now() - Date.parse(this.summary.startedAt) > l.timeMs) return `the run's time limit (${showDuration(l.timeMs)}) is reached`;
    if (this.turnsUsed >= l.turns) return `the run's ${l.turns} agent turns are used`;
    return this.overSpend();
  }

  private overSpend(): string | null {
    const l = this.summary.limits;
    const s = this.env.spend();
    if (l.usd !== undefined && s.total !== null && s.total >= l.usd) return `the run's spend limit ($${l.usd}) is reached`;
    if (l.usdPerWeek !== undefined && s.week !== null && s.week >= l.usdPerWeek) return `the run's weekly spend limit ($${l.usdPerWeek} a week) is reached`;
    return null;
  }

  /** A deadline that aborts a wait when the run's time limit comes first. */
  private deadline(): { signal: AbortSignal; clear: () => void; why: () => string | null } {
    const ac = new AbortController();
    const end = Date.parse(this.summary.startedAt) + this.summary.limits.timeMs;
    const onStop = () => ac.abort();
    this.abort.signal.addEventListener("abort", onStop, { once: true });
    let timedOut = false;
    const timer = this.env.timer(end, ac.signal).then(
      () => {
        timedOut = true;
        ac.abort();
      },
      () => {},
    );
    void timer;
    return {
      signal: ac.signal,
      clear: () => {
        this.abort.signal.removeEventListener("abort", onStop);
        if (!ac.signal.aborted) ac.abort();
      },
      why: () => (this.stopping ? "stopped" : timedOut ? `the run's time limit (${showDuration(this.summary.limits.timeMs)}) is reached` : null),
    };
  }

  private async settle(entry: RecordEntry, result: unknown) {
    entry.done = true;
    entry.result = result;
    await this.files.appendRecord(entry);
    return result;
  }

  private async settleError(entry: RecordEntry, e: HostError): Promise<never> {
    entry.done = true;
    entry.error = { name: e.kind, message: e.message, ...(e.extra ? { extra: e.extra } : {}) };
    await this.files.appendRecord(entry);
    throw e;
  }

  /** While paused (by the user or a temporary error), calls wait here. */
  private async gateOpen() {
    while (this.resumeGate) await this.resumeGate.promise;
    if (this.stopping) throw new HostError("StopError", "The run was stopped.");
  }

  /** Run `fn`; a temporary error pauses the run and Resume retries it. */
  private async retrying<T>(step: RunStep | null, fn: () => Promise<T>): Promise<T> {
    for (;;) {
      await this.gateOpen();
      try {
        return await fn();
      } catch (e) {
        if (!(e instanceof TemporaryError) || this.stopping) throw e;
        this.resumeGate ??= gate();
        if (step) this.endStep(step, "waiting", `Paused: ${e.message}`);
        this.set({ status: "paused", statusDetail: `${e.message} · Resume retries the step` });
        await this.notifySafe(`${this.summary.playbook} paused: ${e.message}`);
      }
    }
  }

  private async notifySafe(text: string) {
    await this.env.notify(text).catch(() => {});
  }

  /** An entry that was in flight when Swan stopped. */
  private async resumeEntry(entry: RecordEntry, args: unknown): Promise<unknown> {
    if ((entry.kind === "run" && entry.phase === "executing") || entry.kind === "agent") {
      // It may have done its work: don't repeat it without the user.
      this.resumeGate ??= gate();
      this.set({ status: "paused", statusDetail: `Swan stopped while this step ran: ${entry.kind === "run" ? oneLine(String((entry.input as { line?: string })?.line ?? ""), 80) : "an agent step"}. Resume runs it again; Stop ends the run.` });
    }
    entry.phase = undefined;
    return this.execute(entry, args);
  }

  private async execute(entry: RecordEntry, args: unknown): Promise<unknown> {
    try {
      switch (entry.kind) {
        case "now":
          return this.settle(entry, new Date(this.env.now()).toISOString());
        case "run":
          return await this.doRun(entry, args as RunArgs);
        case "agent":
          return await this.doAgent(entry, args as AgentArgs);
        case "approve":
          return await this.doApprove(entry, args as { question: string; timeout?: number });
        case "notify": {
          const text = String((args as { text: string }).text).slice(0, 4000);
          this.addStep("notify", text, undefined, "done");
          await this.retrying(null, () => this.env.notify(text));
          return this.settle(entry, null);
        }
        case "suggest":
          return await this.doSuggest(entry, args as Record<string, unknown>);
        case "decisions": {
          this.unreadAnswer = false;
          const d = await this.env.decisions();
          this.noteAccepted(d);
          if (d.length) this.addStep("decisions", `${d.length} answer${d.length === 1 ? "" : "s"}: ${d.map((x) => `${x.title} → ${x.action}${x.comment ? ` (“${oneLine(x.comment, 200)}”)` : ""}`).join("; ")}`, undefined, "done");
          return this.settle(entry, d);
        }
        case "sleep":
          return await this.doSleep(entry, args as { ms?: number; until?: string; label: string });
        case "checkpoint":
          return await this.doCheckpoint(entry, args as { state: Record<string, unknown>; summary?: string });
        case "end": {
          const reason = String((args as { reason: string }).reason ?? "");
          this.ending = reason;
          this.addStep("end", reason || "Ended", undefined, "done");
          return this.settle(entry, null);
        }
        case "playbook":
          return await this.doPlaybook(entry, args as { name: string; inputs: Record<string, unknown> });
        default:
          throw new HostError("PlaybookError", `unknown call ${entry.kind}`);
      }
    } catch (e) {
      if (e instanceof HostError) return this.settleError(entry, e);
      if (e instanceof FatalError || e instanceof Restart || this.stopping) throw e;
      // Swan couldn't do the step (no sandbox, a persona error): the playbook can catch it.
      return this.settleError(entry, new HostError("PlaybookError", errMsg(e)));
    }
  }

  private async doRun(entry: RecordEntry, a: RunArgs) {
    const line = commandLine(a.strings, a.values);
    if (!line) throw new HostError("PlaybookError", "run`` with an empty command");
    const step = this.addStep("run", line);
    const started = Date.now();
    const dl = this.deadline();
    try {
      const r = await this.retrying(step, () =>
        this.env.command({
          started: () => {
            entry.phase = "executing";
            void this.files.appendRecord(entry);
          },
          line,
          approval: a.approval,
          approvalTimeoutMs: a.approvalTimeout,
          timeoutMs: a.timeout,
          whenAway: this.pb.meta.whenAway,
          unattended: this.unattended(),
          signal: dl.signal,
        }),
      );
      const why = dl.why();
      if (why) throw new HostError(why === "stopped" ? "StopError" : "LimitError", why);
      const out = { code: r.code, stdout: r.stdout.slice(0, OUTPUT_KEPT), stderr: r.stderr.slice(0, 20_000) };
      const shown = [out.stdout.trimEnd(), out.stderr.trim() ? `[stderr]\n${out.stderr.trimEnd()}` : ""].filter(Boolean).join("\n");
      if (r.code !== 0 && !a.nothrow) {
        this.endStep(step, "error", `${shown}\n[exit code ${r.code}]`.trim(), { itemId: r.itemId });
        throw new HostError("RunError", `\`${oneLine(line, 120)}\` exited with ${r.code}${out.stderr.trim() ? `: ${oneLine(out.stderr, 300)}` : ""}`, { code: r.code, stdout: out.stdout, stderr: out.stderr });
      }
      this.endStep(step, "done", shown || "(no output)", { itemId: r.itemId, durationMs: Date.now() - started });
      return this.settle(entry, out);
    } catch (e) {
      if (e instanceof HostError && step.status === "running") this.endStep(step, "error", e.message);
      throw e;
    } finally {
      dl.clear();
    }
  }

  private async doAgent(entry: RecordEntry, a: AgentArgs) {
    let output: Record<string, Field>;
    try {
      output = parseFields(a.output as Record<string, Spec>, "agent output");
    } catch (e) {
      throw new HostError("PlaybookError", e instanceof SpecError ? e.message : errMsg(e));
    }
    const schema = zodRecord(output);
    const prompt = String(a.prompt);
    const step = this.addStep("agent", prompt.split("\n")[0]!);
    const dl = this.deadline();
    const limits = (a.limits ?? {}) as { turns?: number; time?: string | number };
    const left = this.summary.limits.turns - this.turnsUsed;
    try {
      entry.phase = "executing";
      await this.files.appendRecord(entry);
      let timeMs: number | undefined;
      try {
        timeMs = limits.time !== undefined ? durationMs(limits.time, "agent limits.time") : undefined;
      } catch (e) {
        throw new HostError("PlaybookError", errMsg(e));
      }
      const r = await this.retrying(step, () =>
        this.env.agent({
          prompt,
          sees: a.sees ?? {},
          output,
          tools: Array.isArray(a.tools) ? a.tools.map(String) : undefined,
          model: typeof a.model === "string" ? a.model : undefined,
          maxTurns: Math.max(1, Math.min(limits.turns ?? DEFAULT_AGENT_TURNS, left)),
          timeMs,
          unattended: this.unattended(),
          signal: dl.signal,
          validate: (v) => {
            const p = schema.safeParse(v);
            return p.success ? null : p.error.issues.map((i) => `${i.path.join(".") || "(top)"}: ${i.message}`).join("; ");
          },
          overBudget: () => this.overSpend() ?? (this.env.now() - Date.parse(this.summary.startedAt) > this.summary.limits.timeMs ? "the run's time limit is reached" : null),
        }),
      );
      this.turnsUsed += r.turns;
      this.set({ turnsUsed: this.turnsUsed });
      const why = dl.why();
      if (why) throw new HostError(why === "stopped" ? "StopError" : "LimitError", why);
      this.endStep(step, "done", JSON.stringify(r.value), { itemId: r.itemId });
      return this.settle(entry, r.value);
    } catch (e) {
      if (e instanceof HostError && step.status === "running") this.endStep(step, "error", e.message);
      throw e;
    } finally {
      dl.clear();
    }
  }

  private async doApprove(entry: RecordEntry, a: { question: string; timeout?: number }) {
    const step = this.addStep("approve", a.question, undefined, "waiting");
    const dl = this.deadline();
    try {
      this.set({ status: "waiting", statusDetail: `Waiting for you: ${oneLine(a.question, 100)}` });
      const ok = await this.retrying(step, () => this.env.approve({ question: a.question, timeoutMs: a.timeout, signal: dl.signal }));
      const why = dl.why();
      if (why) throw new HostError(why === "stopped" ? "StopError" : "LimitError", why);
      this.set({ status: "running", statusDetail: undefined });
      if (!ok) {
        this.endStep(step, "error", "Denied");
        throw new HostError("ApprovalError", `Not approved: ${oneLine(a.question, 200)}`);
      }
      this.endStep(step, "done", "Approved");
      return this.settle(entry, true);
    } finally {
      dl.clear();
    }
  }

  private async doSuggest(entry: RecordEntry, a: Record<string, unknown>) {
    const actions = actionsOf(a.actions);
    const title = String(a.title).slice(0, 300);
    const key = String(a.key ?? title).slice(0, 200);
    const id = await this.env.suggest({ title, detail: typeof a.detail === "string" ? a.detail.slice(0, 2000) : undefined, kind: String(a.kind ?? "suggestion").slice(0, 40), key, actions });
    this.addStep("suggest", title, typeof a.detail === "string" ? a.detail : undefined, "done");
    this.set({ lastSuggestion: title });
    return this.settle(entry, id);
  }

  private async sleepUntil(t: number, onAnswer: boolean): Promise<void> {
    if (onAnswer && this.unreadAnswer) {
      this.unreadAnswer = false;
      t = this.env.now();
    }
    const end = Date.parse(this.summary.startedAt) + this.summary.limits.timeMs;
    const target = Math.min(t, end);
    this.set({ status: "sleeping", wakeAt: new Date(target).toISOString(), statusDetail: undefined });
    const ac = new AbortController();
    const onStop = () => ac.abort();
    this.abort.signal.addEventListener("abort", onStop, { once: true });
    this.wakeEarly = () => ac.abort();
    this.wakeOnAnswer = onAnswer;
    try {
      await this.env.wait(target, ac.signal).catch(() => {});
    } finally {
      this.wakeEarly = null;
      this.abort.signal.removeEventListener("abort", onStop);
    }
    await this.gateOpen(); // a paused sleeping run wakes when resumed
    this.set({ status: "running", wakeAt: undefined });
    if (this.stopping) throw new HostError("StopError", "The run was stopped.");
    if (target < t && this.env.now() >= end) throw new HostError("LimitError", `the run's time limit (${showDuration(this.summary.limits.timeMs)}) is reached`);
  }

  private async doSleep(entry: RecordEntry, a: { ms?: number; until?: string; label: string }) {
    if (!entry.wakeAt) {
      const t = a.until ? Date.parse(a.until) : this.env.now() + (a.ms ?? 0);
      if (!Number.isFinite(t)) throw new HostError("PlaybookError", "sleep() needs a duration, until() a date");
      entry.wakeAt = new Date(t).toISOString();
      await this.files.appendRecord(entry);
    }
    const t = Date.parse(entry.wakeAt);
    const step = this.addStep("sleep", a.until ? `Until ${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC` : `Sleep ${a.label}`, undefined, "waiting");
    await this.sleepUntil(t, !a.until);
    this.endStep(step, "done");
    return this.settle(entry, null);
  }

  /**
   * Accepting a suggestion is the user asking for it, so what the run does about it may ask them, also
   * in a run a schedule or watcher started. (Away from Swan, the session still applies the unattended rules.)
   */
  private noteAccepted(decisions: unknown) {
    this.accepted = Array.isArray(decisions) && (decisions as Decision[]).some((d) => d.action !== "dismiss");
  }

  private unattended() {
    return !this.accepted && ["schedule", "watcher"].includes(this.summary.origin.kind);
  }

  private async doCheckpoint(entry: RecordEntry, a: { state: Record<string, unknown>; summary?: string }) {
    const r = zodRecord(this.stateFields).safeParse(a.state ?? {});
    if (!r.success) throw new HostError("PlaybookError", `checkpoint(): state doesn't match meta.state: ${r.error.issues.map((i) => `${i.path.join(".") || "(top)"}: ${i.message}`).join("; ")}`);
    const n = (this.saved?.n ?? 0) + 1;
    if (n > this.summary.limits.iterations) return this.hitLimit(`the run's ${this.summary.limits.iterations} iterations are done`);
    // The record is dropped: what's after this point starts a new one.
    this.saved = { n, state: r.data, at: nowIso(), hash: this.pb.hash, edits: this.saved?.edits ?? [] };
    Object.keys(this.state).forEach((k) => delete this.state[k]);
    Object.assign(this.state, r.data);
    await this.files.saveState(this.saved);
    await this.settle(entry, null);
    this.record = [];
    await this.files.resetRecord();
    this.seq = 0;
    this.accepted = false;
    const cur = this.iterations.at(-1)!;
    cur.steps.push({ id: randomId("st_", 4), kind: "checkpoint", label: "Checkpoint", status: "done", at: nowIso() });
    cur.endedAt = nowIso();
    cur.summary = a.summary ? oneLine(a.summary, 200) : this.summarize(cur);
    this.iterations.push({ n, startedAt: nowIso(), summary: "", steps: [] });
    if (this.iterations.length > ITERATIONS_KEPT) this.iterations.splice(0, this.iterations.length - ITERATIONS_KEPT);
    this.stepsChanged(this.iterations.at(-1)!);
    this.set({ iterations: n });
    // A newer approved version takes over from here: the body starts again from the top with this state.
    const latest = await this.hooks.latest();
    if (latest && latest.hash !== this.pb.hash) {
      this.addStep("log", `Now running the new version of ${this.summary.playbook}`, undefined, "done");
      this.engine?.kill(new Restart(latest));
      return new Promise(() => {}); // never answered: the body is replaced
    }
    return null;
  }

  private async doPlaybook(entry: RecordEntry, a: { name: string; inputs: Record<string, unknown> }) {
    if (this.summary.origin.kind === "playbook") throw new HostError("PlaybookError", "playbook() is one level deep: a playbook started by another can't start a third.");
    const step = this.addStep("playbook", `${a.name}`, JSON.stringify(a.inputs));
    const dl = this.deadline();
    try {
      const r = await this.env.playbook(a.name, a.inputs ?? {}, dl.signal);
      if (r.status !== "done") {
        this.endStep(step, "error", r.reason);
        throw new HostError("PlaybookError", `playbook ${a.name} ${r.status}${r.reason ? `: ${r.reason}` : ""}`);
      }
      this.endStep(step, "done", r.reason);
      return this.settle(entry, { value: r.value ?? null, reason: r.reason ?? "" });
    } finally {
      dl.clear();
    }
  }
}

interface RunArgs {
  strings: string[];
  values: unknown[];
  approval?: Approval;
  approvalTimeout?: number;
  timeout?: number;
  nothrow?: boolean;
}
interface AgentArgs {
  prompt: string;
  sees?: unknown;
  output: unknown;
  tools?: unknown[];
  model?: unknown;
  limits?: unknown;
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}
