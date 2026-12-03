// Every run of every persona: starting (by hand, from an agent, from a trigger), concurrency keys,
// resuming after a restart, pause / resume / stop, spend, and what the app sees.

import type { ChatItem, GoalWaits, PendingApproval, PlanState, RunDetail, RunOrigin, RunStep, RunSummary, SessionSummary, Suggestion } from "@ph/shared";
import { RUN_LIVE } from "@ph/shared";
import { debounce, errMsg, log, nowIso, randomId, TypedEmitter } from "../util.js";
import type { StepContext } from "../agent/session.js";
import { goalOf } from "./goal.js";
import { PlaybookNotRunnable, type PlaybookLibrary } from "./library.js";
import { limitsOf, PlaybookRun, type Reply, type RunEnv } from "./runner.js";
import { concurrencyKey, runKey, type Playbook } from "./source.js";
import { withDefaults } from "./spec.js";
import type { RunFiles } from "./store.js";
import type { SuggestionInbox } from "./suggestions.js";
import { WaitLog } from "./waits.js";

/** What the manager needs from Swan's sessions for each run. */
export interface RunHosts {
  /** A hidden session for the run's commands, approvals and agent steps. */
  createHost(personaId: string, runId: string, label: string): string;
  /** A schedule's or watcher's turn, in a session of its own that hosts the run. */
  startTurn(personaId: string, runId: string, label: string, prompt: string): string;
  /** What the turn's agent said last, for the end of a turn run. */
  lastText(sessionId: string): string;
  interrupt(sessionId: string): void;
  env(run: () => RunSummary, extras: { playbook: RunEnv["playbook"]; spend: RunEnv["spend"]; plan: (steps: RunStep[]) => void; context: { load: (ref: string) => Promise<StepContext | null>; save: (ref: string, c: StepContext) => Promise<void> } }): RunEnv;
  items(sessionId: string): ChatItem[];
  approvals(sessionId: string): PendingApproval[];
  /** The conversation a run reports to, and the plan list there. */
  report(sessionId: string, title: string, detail: string, text: string, ok: boolean): void;
  setPlan(sessionId: string, plan: PlanState | undefined): void;
  notify(run: RunSummary, text: string, failed?: boolean): void;
  /** The run sleeps for a while or ended: its sandbox can go. */
  idle(sessionId: string): void;
  /** The run ended and its checkout goes; true when that was kept for changes that aren't committed. */
  ended(sessionId: string): Promise<boolean>;
  /** Remove the checkout whatever is in it. */
  removeCheckout(sessionId: string): Promise<void>;
  /** The run is gone: its session and files go too. */
  forget(sessionId: string): Promise<void>;
  /** What the user typed to start a goal. */
  started(sessionId: string, text: string): void;
  /** After a restart: what the user said to this run may still have to be consolidated into memory. */
  remember(sessionId: string): void;
}

export class RunRefused extends Error {
  /** `final`: asking again won't help (bad inputs, skipped for a run that has its key). */
  constructor(message: string, readonly final = false) {
    super(message);
  }
}

interface Spend {
  byDay: Record<string, number>;
  unpriced: boolean;
  credits?: number;
  warned?: boolean; // that its dollar limit can't count
}

const LONG_SLEEP_MS = 5 * 60_000; // longer than this, the run's sandbox stops until it wakes
const KEEP_MS = 60 * 86_400_000; // finished runs are removed after this
const REMEMBER_MS = 7 * 86_400_000; // how far back a restart looks for runs whose memory isn't consolidated
const TURN_LIMITS = { timeMs: 0, iterations: 0, turns: 0 };

export class RunManager extends TypedEmitter<{ updated: [RunSummary]; step: [string] }> {
  private runs = new Map<string, PlaybookRun>();
  private finished = new Map<string, RunSummary>();
  private spend = new Map<string, Spend>(); // run id
  private bySession = new Map<string, string>(); // host session id -> run id
  private waiters = new Map<string, ((r: RunSummary) => void)[]>();
  private emitStep = new Map<string, () => void>();
  private turns = new Map<string, RunSummary>(); // live schedule and watcher turns, by run id
  private stopTurn = new Set<string>();
  private turnWorked = new Set<string>(); // its session started the turn (idle before that is the sandbox being ready)

  constructor(
    private lib: PlaybookLibrary,
    private hosts: RunHosts,
    readonly suggestions: SuggestionInbox,
    readonly waits = new WaitLog(),
  ) {
    super();
  }

  /** Runs on disk: live ones resume (an overdue one wakes once), finished ones are listed. */
  async load() {
    for (const s of await this.lib.store.list()) {
      if (!RUN_LIVE.includes(s.status) && Date.now() - Date.parse(s.endedAt ?? s.updatedAt) > KEEP_MS && !s.goal?.checkout?.kept) {
        await this.hosts.forget(s.sessionId).catch((e) => log.warn("playbooks", `${s.id}: ${errMsg(e)}`));
        await this.lib.store.files(s.id).remove();
        continue;
      }
      this.bySession.set(s.sessionId, s.id);
      const files = this.lib.store.files(s.id);
      this.spend.set(s.id, await files.loadSpend());
      if (s.kind === "playbook" && Date.now() - Date.parse(s.endedAt ?? s.updatedAt) < REMEMBER_MS) this.hosts.remember(s.sessionId);
      if (!RUN_LIVE.includes(s.status)) {
        this.finished.set(s.id, s);
        continue;
      }
      if (s.kind === "turn") {
        // Its turn ended with the process: say so, as a conversation does.
        const ended = { ...s, status: "failed" as const, statusDetail: "Swan stopped during the turn", endedAt: nowIso(), updatedAt: nowIso() };
        await files.saveSummary(ended);
        this.finished.set(s.id, ended);
        continue;
      }
      this.attach(s, files);
    }
    // Only once all are known: a run may wait for one it started.
    for (const r of [...this.runs.values()]) if (r.summary.status !== "queued") void r.start();
    for (const r of this.runs.values()) if (r.summary.status === "queued") this.startQueued(r);
  }

  private attach(s: RunSummary, files: RunFiles): PlaybookRun {
    const env = this.hosts.env(() => run.summary, {
      playbook: (name, inputs, signal, o) => this.child(run.summary, name, inputs, signal, o),
      spend: () => this.spendOf(run.summary.id),
      plan: (steps) => this.plan(run.summary, steps),
      context: { load: (ref) => files.loadContext<StepContext>(ref), save: (ref, c) => files.saveContext(ref, c) },
    });
    const run: PlaybookRun = new PlaybookRun(s, files, env, {
      changed: (r) => this.changed(r),
      stepsChanged: () => this.stepped(r.id),
      latest: () => this.lib.latestApproved(r.personaId, r.playbook),
      version: (h) => this.lib.version(h),
      waited: (w) => void this.waits.add(w),
    });
    const r = s;
    this.runs.set(s.id, run);
    return run;
  }

  private stepped(id: string) {
    let f = this.emitStep.get(id);
    if (!f) this.emitStep.set(id, (f = debounce(() => this.emit("step", id), 150)));
    f();
  }

  private changed(r: RunSummary) {
    this.emit("updated", this.withSpend(r));
    if (r.status === "sleeping" && r.wakeAt && Date.parse(r.wakeAt) - Date.now() > LONG_SLEEP_MS && !this.runs.get(r.id)?.working) this.hosts.idle(r.sessionId);
    this.idleWhileAsking(r);
    if (RUN_LIVE.includes(r.status)) return;
    // Ended.
    const run = this.runs.get(r.id);
    if (!run) return;
    this.runs.delete(r.id);
    this.finished.set(r.id, r);
    void this.hosts.ended(r.sessionId).then((kept) => kept && this.patchFinished(r.id, { kept }));
    void this.lib.store.files(r.id).dropContexts();
    void this.suggestions.dropRun(r.id);
    if (r.origin.sessionId) this.hosts.setPlan(r.origin.sessionId, undefined);
    // Waiters hear of the end once it is on disk.
    const waiters = this.waiters.get(r.id) ?? [];
    this.waiters.delete(r.id);
    void this.lib.store.files(r.id).flush().finally(() => waiters.forEach((w) => w(r)));
    const waited = this.waitedFor.delete(r.id);
    if (r.origin.sessionId && !r.origin.parentRunId && !waited) {
      const ok = r.status === "done";
      this.hosts.report(r.origin.sessionId, ok ? `Playbook ${r.playbook} finished` : `Playbook ${r.playbook} ${r.status}`, r.statusDetail ?? "", `[Playbook run ${r.id} (${r.playbook}) ${r.status}]\n${r.statusDetail ?? ""}${r.result !== undefined && typeof r.result !== "string" ? `\nResult: ${JSON.stringify(r.result).slice(0, 4000)}` : ""}`, ok);
    }
    if (r.origin.kind !== "playbook" && r.status !== "stopped") this.hosts.notify(r, r.status === "done" ? (r.statusDetail ?? "Finished") : `${r.status}: ${r.statusDetail ?? ""}`, r.status !== "done");
    // The next run waiting for the same key.
    const key = this.keyOf(r);
    if (key) for (const q of this.runs.values()) if (q.summary.status === "queued" && this.keyOf(q.summary) === key) return this.startQueued(q);
  }

  private async patchFinished(id: string, checkout: { kept: boolean }): Promise<RunSummary> {
    const r = this.finished.get(id);
    if (!r?.goal?.checkout) throw new Error("That run has no checkout.");
    const next = { ...r, goal: { ...r.goal, checkout: { ...r.goal.checkout, ...checkout } } };
    this.finished.set(id, next);
    await this.lib.store.files(id).saveSummary(next);
    this.emit("updated", this.withSpend(next));
    return this.withSpend(next);
  }

  /** An ended goal's checkout that was kept for its changes: remove it with them. The branch stays. */
  async removeCheckout(id: string): Promise<RunSummary> {
    const r = this.finished.get(id);
    if (!r?.goal?.checkout?.kept) throw new Error("That goal has no checkout to remove.");
    await this.hosts.removeCheckout(r.sessionId);
    return this.patchFinished(id, { kept: false });
  }

  private asking = new Map<string, NodeJS.Timeout>();

  /** A question may wait for days: between steps, the sandbox stops after a while, as in a long sleep. */
  private idleWhileAsking(r: RunSummary) {
    const id = r.need && (r.need.kind === "ask" || r.need.kind === "stuck") ? r.need.id : null;
    const key = `${r.id}/${id}`;
    if (id && this.asking.has(key)) return;
    for (const [k, t] of this.asking) {
      if (!k.startsWith(`${r.id}/`)) continue;
      clearTimeout(t);
      this.asking.delete(k);
    }
    if (!id) return;
    const t = setTimeout(() => !this.runs.get(r.id)?.working && this.hosts.idle(r.sessionId), LONG_SLEEP_MS);
    t.unref();
    this.asking.set(key, t);
  }

  private waitedFor = new Set<string>(); // runs whose result goes back as a tool result, not a message

  private plan(r: RunSummary, steps: RunStep[]) {
    const shown = steps.filter((s) => s.kind !== "log" && s.kind !== "decisions");
    const plan: PlanState | undefined = shown.length
      ? { source: "playbook", title: r.playbook, steps: shown.slice(-12).map((s) => ({ text: s.label.slice(0, 200), status: s.status === "running" || s.status === "waiting" ? "in_progress" : "done" })), updatedAt: nowIso() }
      : undefined;
    this.hosts.setPlan(r.sessionId, plan);
    if (r.origin.sessionId) this.hosts.setPlan(r.origin.sessionId, RUN_LIVE.includes(r.status) ? plan : undefined);
  }

  // ---------- spend ----------

  /** A model request of a run's host session. */
  recordUsage(sessionId: string, costUsd: number | null, ts: string, credits?: number) {
    const id = this.bySession.get(sessionId);
    if (!id) return;
    const s = this.spend.get(id) ?? { byDay: {}, unpriced: false };
    if (costUsd === null) s.unpriced = true;
    else s.byDay[ts.slice(0, 10)] = (s.byDay[ts.slice(0, 10)] ?? 0) + costUsd;
    if (credits) s.credits = (s.credits ?? 0) + credits;
    const run = this.runs.get(id);
    const r = run?.summary;
    if (costUsd === null && !s.warned && r && r.limits.credits === undefined && (r.limits.usd !== undefined || r.limits.usdPerWeek !== undefined)) {
      s.warned = true;
      run.warn(`Its dollar limit doesn't count this model: Swan has no price for it.${credits !== undefined ? " Use limits.credits for Copilot." : ""}`);
    }
    this.spend.set(id, s);
    void this.lib.store.files(id).saveSpend(s);
    if (r) this.emit("updated", this.withSpend(r));
  }

  private spendOf(id: string): { week: number | null; total: number | null; credits?: number } {
    const s = this.spend.get(id);
    if (!s) return { week: 0, total: 0 };
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
    const week = Object.entries(s.byDay).filter(([d]) => d >= since).reduce((n, [, v]) => n + v, 0);
    const total = Object.values(s.byDay).reduce((n, v) => n + v, 0);
    // Unpriced usage (a subscription, a local model) can't count against a dollar limit.
    return { week: s.unpriced && week === 0 ? null : week, total: s.unpriced && total === 0 ? null : total, ...(s.credits ? { credits: s.credits } : {}) };
  }

  private withSpend(r: RunSummary): RunSummary {
    const s = this.spendOf(r.id);
    return { ...r, usdWeek: s.week, usdTotal: s.total, ...(s.credits ? { creditsTotal: s.credits } : {}) };
  }

  // ---------- starting ----------

  private keyOf(r: RunSummary): string | null {
    return r.concurrencyKey ?? null;
  }

  /**
   * Start a run of an approved playbook. `origin.sessionId`: the conversation it reports to.
   * Throws RunRefused (changed outside Swan, bad inputs, skipped for its concurrency key).
   */
  async start(personaId: string, name: string, given: Record<string, unknown>, origin: RunOrigin): Promise<RunSummary> {
    let pb: Playbook;
    let version: number;
    try {
      ({ pb, version } = await this.lib.runnable(personaId, name));
    } catch (e) {
      if (e instanceof PlaybookNotRunnable) throw new RunRefused(e.message);
      throw e;
    }
    let inputs: Record<string, unknown>;
    try {
      inputs = withDefaults(pb.inputs, given, "inputs");
    } catch (e) {
      throw new RunRefused(errMsg(e), true);
    }
    const key = pb.meta.concurrency ? concurrencyKey(pb.meta.concurrency.key, inputs) : undefined;
    const holders = key ? [...this.runs.values()].filter((r) => this.keyOf(r.summary) === key) : [];
    if (holders.length && pb.meta.concurrency!.ifRunning === "skip") throw new RunRefused(`Skipped: ${holders[0]!.summary.playbook} (${holders[0]!.id}) is already running for "${key}".`, true);
    if (holders.length && pb.meta.concurrency!.ifRunning === "cancel") for (const h of holders) h.stop();

    const id = randomId("run_", 5);
    const label = `playbook ${name}`;
    const sessionId = this.hosts.createHost(personaId, id, label);
    this.bySession.set(sessionId, id);
    const ts = nowIso();
    const summary: RunSummary = {
      id,
      personaId,
      playbook: name,
      kind: "playbook",
      key: runKey(pb, inputs),
      inputs,
      hash: pb.hash,
      version,
      status: "queued",
      origin,
      sessionId,
      startedAt: ts,
      updatedAt: ts,
      iterations: 0,
      turnsUsed: 0,
      usdWeek: 0,
      usdTotal: 0,
      limits: limitsOf(pb),
      ...(pb.meta.goal ? { goal: goalOf(pb, inputs) } : {}),
      ...(key ? { concurrencyKey: key } : {}),
    };
    const files = this.lib.store.files(id);
    await files.ensure();
    await files.saveSummary(summary);
    const run = this.attach(summary, files);
    const waiting = holders.length && pb.meta.concurrency!.ifRunning === "queue";
    if (waiting) {
      run.summary = { ...run.summary, statusDetail: `Waiting for ${holders[0]!.summary.playbook} (${holders[0]!.id}) to finish: "${key}"` };
      void files.saveSummary(run.summary);
      this.emit("updated", run.summary);
    } else void run.start();
    if (summary.goal && origin.kind === "hand") this.hosts.started(sessionId, String(inputs[pb.meta.goal!.from]));
    log.info("playbooks", `started ${id}: ${personaId}/${name} (${origin.label})`);
    return this.withSpend(run.summary);
  }

  private startQueued(r: PlaybookRun) {
    const key = this.keyOf(r.summary);
    const busy = key && [...this.runs.values()].some((x) => x !== r && x.summary.status !== "queued" && this.keyOf(x.summary) === key);
    if (!busy) void r.start();
  }

  /** A run as a step of another (playbook()): one level deep, its result back to the parent. */
  private async child(parent: RunSummary, name: string, inputs: Record<string, unknown>, signal: AbortSignal, o?: Parameters<RunEnv["playbook"]>[3]) {
    let id = o?.id && (this.runs.has(o.id) || this.finished.has(o.id)) ? o.id : undefined;
    if (!id) {
      try {
        id = (await this.start(parent.personaId, name, inputs, { kind: "playbook", label: `playbook ${parent.playbook}`, parentRunId: parent.id })).id;
        await o?.started(id);
      } catch (e) {
        return { status: "failed" as const, reason: errMsg(e) };
      }
    }
    const onAbort = () => this.runs.get(id)?.stop();
    signal.addEventListener("abort", onAbort, { once: true });
    const end = await this.waitFor(id);
    signal.removeEventListener("abort", onAbort);
    return { status: end.status, value: end.result, reason: end.statusDetail };
  }

  /** Resolves when the run ends; its report then goes to the caller, not as a message. */
  waitFor(id: string, asResult = false): Promise<RunSummary> {
    if (asResult) this.waitedFor.add(id);
    const done = this.finished.get(id);
    if (done) return Promise.resolve(done);
    return new Promise((res) => this.waiters.set(id, [...(this.waiters.get(id) ?? []), res]));
  }

  /** Stop waiting for a result (the agent's turn ended): the run reports by message instead. */
  unwait(id: string) {
    this.waitedFor.delete(id);
  }

  // ---------- schedule and watcher turns ----------

  /**
   * A schedule's or watcher's agent turn, as a run: its own session and page, no conversation
   * (decision 4). The run follows the session's status.
   */
  async startTurn(personaId: string, label: string, prompt: string, kind: "schedule" | "watcher"): Promise<RunSummary> {
    const id = randomId("run_", 5);
    const ts = nowIso();
    const summary: RunSummary = {
      id,
      personaId,
      playbook: label,
      kind: "turn",
      inputs: {},
      hash: "",
      version: 0,
      status: "running",
      origin: { kind, label },
      sessionId: "",
      startedAt: ts,
      updatedAt: ts,
      iterations: 0,
      turnsUsed: 0,
      usdWeek: 0,
      usdTotal: 0,
      limits: TURN_LIMITS,
    };
    this.turns.set(id, summary);
    summary.sessionId = this.hosts.startTurn(personaId, id, label, prompt);
    this.bySession.set(summary.sessionId, id);
    const files = this.lib.store.files(id);
    await files.ensure();
    await files.saveSummary(summary);
    this.emit("updated", summary);
    return summary;
  }

  /** A run's session changed status: a turn run follows it. */
  sessionStatus(s: SessionSummary) {
    const id = this.bySession.get(s.id);
    const r = id ? this.turns.get(id) : undefined;
    if (!r) return;
    let next: Partial<RunSummary> | null = null;
    if (s.status === "running" || s.status === "awaiting_approval") this.turnWorked.add(r.id);
    if (s.status === "running" || s.status === "starting") next = { status: "running", statusDetail: s.intent };
    else if (s.status === "awaiting_approval") next = { status: "waiting", statusDetail: undefined };
    else if (s.status === "error") next = { status: "failed", statusDetail: s.statusDetail, endedAt: nowIso() };
    else if ((s.status === "idle" || s.status === "stopped") && (this.turnWorked.has(r.id) || this.stopTurn.has(r.id))) {
      this.turnWorked.delete(r.id);
      const stopped = this.stopTurn.delete(r.id);
      const said = this.hosts.lastText(s.id);
      next = { status: stopped ? "stopped" : "done", statusDetail: stopped ? "Stopped by you" : said ? said.replace(/\s+/g, " ").slice(0, 200) : "Finished", endedAt: nowIso() };
    }
    if (!next || (next.status === r.status && next.statusDetail === r.statusDetail)) return;
    const u: RunSummary = { ...r, ...next, updatedAt: nowIso() };
    void this.lib.store.files(r.id).saveSummary(u);
    if (RUN_LIVE.includes(u.status)) {
      this.turns.set(r.id, u);
      this.emit("updated", this.withSpend(u));
      return;
    }
    this.turns.delete(r.id);
    this.finished.set(r.id, u);
    this.emit("updated", this.withSpend(u));
    this.hosts.notify(u, u.status === "done" ? (u.statusDetail ?? "Finished") : `${u.status}: ${u.statusDetail ?? ""}`, u.status === "failed");
  }

  // ---------- views and controls ----------

  get(id: string): PlaybookRun | undefined {
    return this.runs.get(id);
  }

  runOf(sessionId: string): string | undefined {
    return this.bySession.get(sessionId);
  }

  list(o: { personaId?: string; all?: boolean } = {}): RunSummary[] {
    const live = [...[...this.runs.values()].map((r) => r.summary), ...this.turns.values()].map((r) => this.withSpend(r));
    const done = o.all ? [...this.finished.values()].map((r) => this.withSpend(r)) : [];
    return [...live, ...done].filter((r) => !o.personaId || r.personaId === o.personaId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async detail(id: string): Promise<RunDetail> {
    const turn = this.turns.get(id);
    if (turn) return { run: this.withSpend(turn), iterations: [], state: null, stateEdits: [], items: this.hosts.items(turn.sessionId), approvals: this.hosts.approvals(turn.sessionId) };
    const live = this.runs.get(id);
    if (live) return { ...live.detail(), run: this.withSpend(live.summary), items: this.hosts.items(live.summary.sessionId), approvals: this.hosts.approvals(live.summary.sessionId) };
    const s = this.finished.get(id);
    if (!s) throw new Error(`no run ${id}`);
    const files = this.lib.store.files(id);
    const saved = await files.loadState();
    return { run: this.withSpend(s), iterations: await files.loadIterations(), state: saved?.state ?? null, stateEdits: saved?.edits ?? [], items: this.hosts.items(s.sessionId), approvals: [] };
  }

  control(id: string, action: string): RunSummary {
    const turn = this.turns.get(id);
    if (turn) {
      if (action !== "stop") throw new Error("A schedule's or watcher's turn can only be stopped.");
      this.stopTurn.add(id);
      this.hosts.interrupt(turn.sessionId);
      return this.withSpend(turn);
    }
    const r = this.runs.get(id);
    if (!r) throw new Error(`run ${id} isn't running`);
    if (action === "pause") r.pause();
    else if (action === "resume") r.resume();
    else if (action === "stop") r.stop();
    else if (action === "wake") r.wake();
    else throw new Error(`unknown action ${action}`);
    return this.withSpend(r.summary);
  }

  private live(id: string): PlaybookRun {
    const r = this.runs.get(id);
    if (!r) throw new Error(`run ${id} isn't running`);
    return r;
  }

  /** Answer ask(), an agent's question, or a run that is stuck. */
  reply(id: string, needId: string, r: Reply): RunSummary {
    const run = this.live(id);
    run.reply(needId, r);
    return this.withSpend(run.summary);
  }

  async comment(id: string, text: string): Promise<RunSummary> {
    const run = this.live(id);
    await run.comment(text);
    return this.withSpend(run.summary);
  }

  setStages(id: string, names: string[]): RunSummary {
    const run = this.live(id);
    run.setStages(names, "user");
    return this.withSpend(run.summary);
  }

  /** Approval cards changed: each run hears of its own. */
  approvalsChanged(list: PendingApproval[]) {
    for (const r of this.runs.values()) r.approvalsChanged(list.filter((a) => a.sessionId === r.summary.sessionId));
  }

  waited(days: number): Promise<GoalWaits> {
    return this.waits.summary(days);
  }

  /** Answer a suggestion; its run wakes to read it. */
  async answer(id: string, action: string, comment?: string): Promise<Suggestion> {
    const s = await this.suggestions.answer(id, action, comment);
    this.runs.get(s.runId)?.answered();
    return s;
  }

  async editState(id: string, state: Record<string, unknown>): Promise<RunDetail> {
    const r = this.runs.get(id);
    if (!r) throw new Error(`run ${id} isn't running`);
    await r.editState(state);
    return this.detail(id);
  }

  /** Swan exits: runs stay as they are on disk and resume on the next start. */
  detachAll() {
    for (const r of this.runs.values()) r.detach();
    this.runs.clear();
  }

  stopAll(personaId?: string) {
    for (const r of this.runs.values()) if (!personaId || r.summary.personaId === personaId) r.stop();
  }
}
