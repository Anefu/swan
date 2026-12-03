import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { TrackerItem, TriggersInfo, TriggerStatus, WatcherTestResult } from "@ph/shared";
import { RunRefused } from "./playbooks/manager.js";
import { intervalMs, type PersonaConfig, type PersonaStore } from "./personas.js";
import { paths } from "./settings.js";
import type { TrackerStore } from "./tracker.js";
import { errMsg, log, shorten, writeFileAtomic } from "./util.js";

type Schedule = PersonaConfig["schedules"][number];
type Watcher = PersonaConfig["watchers"][number];
type When = Omit<Schedule, "prompt">;
type Watch = Omit<Watcher, "prompt">;
/** A playbook's meta.on entry: the same shapes, with inputs (templates over the item) instead of a prompt. */
type OnEntry = (When | Watch) & { inputs: Record<string, unknown> };
/** Anything that starts work by itself: the persona's schedules and watchers, and its playbooks' meta.on. */
interface Trigger {
  name: string; // a playbook's: "playbook.name" (one URL segment)
  on: When | Watch;
  prompt?: string; // what the agent is asked; otherwise the playbook it runs
  run?: { playbook: string; inputs: Record<string, unknown> };
}
type Origin = { kind: "schedule" | "watcher"; label: string };

/** What the trigger manager needs from playbooks (set once the run manager exists). */
export interface PlaybookTriggers {
  /** meta.on of the persona's approved playbooks. */
  triggers(personaId: string): Promise<{ playbook: string; on: OnEntry }[]>;
  /** Start a run; throws why it can't (changed outside Swan, bad inputs, skipped for its key). */
  start(personaId: string, playbook: string, inputs: Record<string, unknown>, origin: Origin): Promise<void>;
  /** The same for a prompt: a run of one agent step. */
  startPrompt(personaId: string, prompt: string, origin: Origin): Promise<void>;
}
const isWatch = (t: When | Watch): t is Watch => !!(t as Watch).get || !!(t as Watch).run;

/** A watcher's request or command, in a persona's sandbox. */
export type PollExec = (personaId: string, argv: string[], timeoutMs?: number) => Promise<{ code: number; stdout: string; stderr: string }>;

interface TState {
  lastRun: string | null;
  failures: number;
  lastError: string | null;
  retryAt: string | null; // after a failure
  day: string;
  firedToday: number;
  seen: Record<string, Record<string, string>>; // scope (tracker URL, or "") -> item id -> changed value
}
interface PState {
  paused: boolean;
  day: string;
  turnsToday: number;
  t: Record<string, TState>;
}

const TICK_MS = 20_000;
const MISSED_GRACE_MS = 2 * 3_600_000; // a schedule missed by less than this runs once on start
const SEEN_MAX = 2000;
const BATCH_MAX = 20;
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const today = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** A value at a dotted path ("fields.updated"); "" is the value itself. */
export function lookup(v: unknown, p: string): unknown {
  if (!p) return v;
  let cur = v;
  for (const k of p.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

const show = (v: unknown) => (v === undefined || v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));

/** API URLs from page URLs, for the shapes a watcher needs most. */
const HELPERS: Record<string, (v: string) => string> = {
  // https://gitlab.example.com/group/project/-/merge_requests/482 -> https://gitlab.example.com/api/v4/projects/group%2Fproject/merge_requests/482
  gitlabApi: (v) => {
    const m = /^(https?:\/\/[^/]+)\/(.+?)\/-\/(merge_requests|issues)\/(\d+)/.exec(v);
    return m ? `${m[1]}/api/v4/projects/${encodeURIComponent(m[2]!)}/${m[3]}/${m[4]}` : v;
  },
  // https://github.com/owner/repo/pull/5 -> https://api.github.com/repos/owner/repo/issues/5
  githubApi: (v) => {
    const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:pull|issues)\/(\d+)/.exec(v);
    return m ? `https://api.github.com/repos/${m[1]}/${m[2]}/issues/${m[3]}` : v;
  },
  urlencode: (v) => encodeURIComponent(v),
};

/** {{path}} lookups and {{helper path}}; nothing else. */
export function render(tpl: string, ctx: Record<string, unknown>): string {
  return tpl.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, expr: string) => {
    const [a, b] = expr.split(/\s+/);
    if (b !== undefined && HELPERS[a!]) return HELPERS[a!]!(show(lookup(ctx, b)));
    return show(lookup(ctx, a!));
  });
}

function scheduleSlot(s: When, now: Date): Date | null {
  if (!s.at) return null;
  const [h, m] = s.at.split(":").map(Number);
  const slot = new Date(now);
  slot.setHours(h!, m!, 0, 0);
  return slot;
}
const dayOk = (s: When, d: Date) => !s.days?.length || s.days.includes(DAYS[d.getDay()] as never);

function nextSlot(s: When, now: Date): Date | null {
  for (let i = 0; i < 8; i++) {
    const d = new Date(now.getTime() + i * 86_400_000);
    const slot = scheduleSlot(s, d)!;
    if (slot > now && dayOk(s, slot)) return slot;
  }
  return null;
}

function scheduleSummary(s: When): string {
  if (s.once) return `Once, ${new Date(s.once.replace(" ", "T")).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}`;
  if (s.every) return `Every ${s.every}`;
  const days = !s.days?.length ? "Every day" : s.days.length === 5 && !s.days.includes("sat") && !s.days.includes("sun") ? "Weekdays" : s.days.map((d) => d[0]!.toUpperCase() + d.slice(1)).join(", ");
  return `${days} at ${s.at}`;
}

/**
 * Schedules and watchers for every persona. Watchers fetch from the persona's sandbox, so their
 * requests pass the proxy with the persona's hosts and credential rules, like the agent's own.
 * The first check of anything only records what is there. Emits "changed" (personaId).
 */
export class TriggerManager extends EventEmitter {
  private state = new Map<string, PState>();
  private running = new Set<string>(); // persona/name
  private timer: NodeJS.Timeout | null = null;
  playbooks?: PlaybookTriggers;

  constructor(
    private d: { personas: PersonaStore; tracker: TrackerStore; pollExec: PollExec },
  ) {
    super();
  }

  start() {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    void this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  private file(personaId: string) {
    return path.join(paths.home, "triggers", `${personaId}.json`);
  }

  private async load(personaId: string): Promise<PState> {
    let st = this.state.get(personaId);
    if (st) return st;
    try {
      st = JSON.parse(await fs.readFile(this.file(personaId), "utf8")) as PState;
    } catch {
      st = { paused: false, day: today(), turnsToday: 0, t: {} };
    }
    this.state.set(personaId, st);
    return st;
  }

  private async save(personaId: string) {
    const st = this.state.get(personaId);
    if (!st) return;
    await fs.mkdir(path.dirname(this.file(personaId)), { recursive: true });
    await writeFileAtomic(this.file(personaId), JSON.stringify(st), 0o644);
    this.emit("changed", personaId);
  }

  private ts(st: PState, name: string): TState {
    const t = (st.t[name] ??= { lastRun: null, failures: 0, lastError: null, retryAt: null, day: today(), firedToday: 0, seen: {} });
    if (t.day !== today()) Object.assign(t, { day: today(), firedToday: 0 });
    return t;
  }

  private async triggers(personaId: string): Promise<Trigger[]> {
    const cfg = this.d.personas.get(personaId)?.config;
    const own = [...(cfg?.schedules ?? []), ...(cfg?.watchers ?? [])].map(({ prompt, ...on }): Trigger => ({ name: on.name, on, prompt }));
    const playbooks = (await this.playbooks?.triggers(personaId).catch((e) => (log.warn("triggers", `${personaId}: playbooks: ${errMsg(e)}`), []))) ?? [];
    return [...own, ...playbooks.map(({ playbook, on }): Trigger => ({ name: `${playbook}.${on.name}`, on, run: { playbook, inputs: on.inputs } }))];
  }

  private async tick() {
    for (const p of this.d.personas.list()) {
      if (!p.config) continue;
      const list = await this.triggers(p.id);
      if (!list.length) continue;
      const st = await this.load(p.id);
      if (st.paused) continue;
      const now = new Date();
      for (const tr of list) {
        const key = `${p.id}/${tr.name}`;
        if (this.running.has(key) || !(await this.due(p.id, st, tr, now))) continue;
        this.running.add(key);
        void this.fire(p.id, tr, now).finally(() => this.running.delete(key));
      }
    }
  }

  private async due(personaId: string, st: PState, tr: Trigger, now: Date): Promise<boolean> {
    const t = this.ts(st, tr.name);
    const last = t.lastRun ? new Date(t.lastRun) : null;
    if (isWatch(tr.on)) return !(t.retryAt && now < new Date(t.retryAt)) && !(last && now.getTime() - last.getTime() < intervalMs(tr.on.every));
    const s = tr.on;
    // A reminder runs once, late if Swan was closed when it was due.
    if (s.once) return !last && now >= new Date(s.once.replace(" ", "T"));
    if (s.every) {
      if (last) return now.getTime() - last.getTime() >= intervalMs(s.every);
      t.lastRun = now.toISOString(); // first one an interval from now
      await this.save(personaId);
      return false;
    }
    const slot = scheduleSlot(s, now)!;
    if (now < slot || !dayOk(s, slot) || (last && last >= slot)) return false;
    if (now.getTime() - slot.getTime() > MISSED_GRACE_MS) {
      Object.assign(t, { lastRun: slot.toISOString(), lastError: `Skipped ${s.at} on ${today(slot)}: Swan wasn't running then.` });
      await this.save(personaId);
      return false;
    }
    return true;
  }

  /** Run a schedule, or check a watcher. */
  private async fire(personaId: string, tr: Trigger, now = new Date()) {
    const st = await this.load(personaId);
    const t = this.ts(st, tr.name);
    t.lastRun = now.toISOString();
    if (isWatch(tr.on)) await this.check(personaId, st, tr, tr.on);
    else if ((await this.begin(personaId, st, tr, { kind: "schedule", label: `schedule ${tr.name}` }, {}, tr.prompt)) === "started") t.lastError = null;
    await this.save(personaId);
  }

  /** Start a run, within the persona's daily limit. "later": it may work at another time; "never": asking again won't help. */
  private async begin(personaId: string, st: PState, tr: Trigger, origin: Origin, ctx: Record<string, unknown>, prompt?: string): Promise<"started" | "later" | "never"> {
    if (st.day !== today()) Object.assign(st, { day: today(), turnsToday: 0 });
    const t = this.ts(st, tr.name);
    const max = this.max(personaId);
    if (st.turnsToday >= max) {
      t.lastError = `Not started: this persona reached its ${max} triggered runs for today (unattended.maxTurnsPerDay).`;
      return "later";
    }
    try {
      if (tr.run) await this.playbooks!.start(personaId, tr.run.playbook, Object.fromEntries(Object.entries(tr.run.inputs).map(([k, v]) => [k, typeof v === "string" ? render(v, ctx) : v])), origin);
      else await this.playbooks!.startPrompt(personaId, prompt!, origin);
    } catch (e) {
      t.lastError = `Not started: ${errMsg(e)}`;
      return e instanceof RunRefused && e.final ? "never" : "later";
    }
    st.turnsToday++;
    t.firedToday++;
    return "started";
  }

  private max(personaId: string) {
    return this.d.personas.get(personaId)?.config?.unattended.maxTurnsPerDay ?? 30;
  }

  /**
   * One check of a watcher: fetch each scope, find what's new. A playbook gets a run for each new item, at most
   * BATCH_MAX a check; a prompt gets one for all of them.
   */
  private async check(personaId: string, st: PState, tr: Trigger, w: Watch) {
    const t = this.ts(st, tr.name);
    try {
      const r = await this.poll(personaId, w, t.seen, tr.prompt);
      t.seen = r.seen;
      t.failures = 0;
      t.retryAt = null;
      t.lastError = r.errors.length ? r.errors.join("; ") : null;
      const left = tr.run ? r.matching.slice(BATCH_MAX) : [];
      if (tr.run) {
        for (const m of r.matching.slice(0, BATCH_MAX)) if ((await this.begin(personaId, st, tr, { kind: "watcher", label: `watcher ${tr.name} · ${m.label}` }, m.ctx)) === "later") left.push(m);
        if (r.matching.length > BATCH_MAX) t.lastError = `${left.length} new items are left for the next check.`;
      } else if (r.matching.length) {
        const shown = r.matching.slice(0, BATCH_MAX).map((m) => m.text);
        const more = r.matching.length - shown.length;
        const prompt = shown.join("\n\n---\n\n") + (more > 0 ? `\n\n(${more} more new items not shown; check the source for the rest.)` : "");
        if ((await this.begin(personaId, st, tr, { kind: "watcher", label: `watcher ${tr.name} · ${r.matching.length} new` }, {}, prompt)) === "later") left.push(...r.matching);
      }
      // Not started yet, so still new to the next check.
      for (const m of left) {
        const seen = t.seen[m.scope];
        if (!seen) continue;
        if (m.was === undefined) delete seen[m.label];
        else seen[m.label] = m.was;
      }
    } catch (e) {
      t.failures++;
      t.lastError = errMsg(e);
      t.retryAt = new Date(Date.now() + Math.min(intervalMs(w.every) * 2 ** t.failures, 3_600_000)).toISOString();
      log.warn("triggers", `${personaId}/${tr.name}: ${t.lastError}`);
    }
  }

  /** The tracker items a forEach watcher covers (not a goal's: it follows its own merge request), or one unscoped run. */
  private async scopes(personaId: string, w: Watch): Promise<{ key: string; ctx: Record<string, unknown> }[]> {
    if (!w.forEach) return [{ key: "", ctx: {} }];
    const f = w.forEach.tracker;
    const items = (await this.d.tracker.list(personaId)).filter((i: TrackerItem) => !(i.runId && i.history.at(-1)?.by !== "user") && (!f.kind || i.kind === f.kind) && f.status.includes(i.status));
    return items.map((i) => ({ key: i.url, ctx: { tracker: i } }));
  }

  private async fetchItems(personaId: string, w: Watch, ctx: Record<string, unknown>): Promise<unknown[]> {
    const argv = w.get
      ? ["curl", "-sS", "--fail-with-body", "--max-time", "30", "-H", "Accept: application/json", render(w.get, ctx)]
      : w.run!.map((a) => render(a, ctx));
    const r = await this.d.pollExec(personaId, argv, 60_000);
    if (r.code !== 0) throw new Error(`${w.get ? "request" : "command"} failed (exit ${r.code}): ${shorten((r.stderr || r.stdout).trim(), 300)}`);
    if (w.run) return r.stdout.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as unknown);
    let body: unknown;
    try {
      body = JSON.parse(r.stdout);
    } catch {
      throw new Error(`the response isn't JSON: ${shorten(r.stdout.trim(), 200)}`);
    }
    const list = lookup(body, w.items);
    if (!Array.isArray(list)) throw new Error(`no list at "${w.items || "(top level)"}" in the response`);
    return list;
  }

  /** Fetch every scope; return what's new against `seen` and the updated record. */
  private async poll(personaId: string, w: Watch, seen: TState["seen"], prompt?: string) {
    const next: TState["seen"] = {};
    const matching: { label: string; text: string; ctx: Record<string, unknown>; scope: string; was: string | undefined }[] = [];
    const errors: string[] = [];
    let checked = 0;
    let found = 0;
    const scopes = await this.scopes(personaId, w);
    for (const sc of scopes) {
      let list: unknown[];
      try {
        list = await this.fetchItems(personaId, w, sc.ctx);
      } catch (e) {
        if (scopes.length === 1) throw e;
        errors.push(`${sc.key}: ${errMsg(e)}`);
        if (seen[sc.key]) next[sc.key] = seen[sc.key]!;
        continue;
      }
      checked++;
      const before = seen[sc.key];
      const mine: Record<string, string> = { ...before };
      for (const it of list) {
        if (w.skip && Object.entries(w.skip).some(([k, v]) => lookup(it, k) === v)) continue;
        const id = lookup(it, w.id);
        if (id === undefined || id === null) continue;
        found++;
        const changed = w.changed ? show(lookup(it, w.changed)) : "";
        const k = String(id);
        if (before && mine[k] !== changed) matching.push({ label: k, text: prompt ? render(prompt, { ...sc.ctx, item: it }) : "", ctx: { ...sc.ctx, item: it }, scope: sc.key, was: mine[k] });
        delete mine[k];
        mine[k] = changed; // most recent last, for trimming
      }
      const keys = Object.keys(mine);
      next[sc.key] = Object.fromEntries(keys.slice(Math.max(0, keys.length - SEEN_MAX)).map((k) => [k, mine[k]!]));
    }
    return { seen: next, matching, errors, checked, found };
  }

  /** One check without recording anything or starting a turn: what would a real run send? */
  async test(personaId: string, name: string): Promise<WatcherTestResult> {
    const tr = (await this.triggers(personaId)).find((x) => x.name === name);
    if (!tr || !isWatch(tr.on)) throw new Error(`no watcher "${name}" in this persona`);
    const r = await this.poll(personaId, tr.on, Object.fromEntries((await this.scopes(personaId, tr.on)).map((s) => [s.key, {}])), tr.prompt);
    const run = tr.run;
    const show = (m: (typeof r.matching)[number]) => ({ label: m.label, text: run ? `Runs ${run.playbook} with ${JSON.stringify(Object.fromEntries(Object.entries(run.inputs).map(([k, v]) => [k, typeof v === "string" ? render(v, m.ctx) : v])))}` : m.text });
    return { checked: r.checked, items: r.found, matching: r.matching.slice(0, 10).map(show), errors: r.errors };
  }

  /** Run a schedule, or check a watcher, now. */
  async runNow(personaId: string, name: string) {
    const tr = (await this.triggers(personaId)).find((x) => x.name === name);
    if (!tr) throw new Error(`no schedule or watcher "${name}" in this persona`);
    await this.fire(personaId, tr);
  }

  /** A turn started by another conversation shares the persona's pause and daily limit. Returns why it can't start. */
  async spendTurn(personaId: string): Promise<string | null> {
    const st = await this.load(personaId);
    if (st.paused) return "Not sent: this persona's schedules and watchers are paused, and so are turns between its conversations.";
    if (st.day !== today()) Object.assign(st, { day: today(), turnsToday: 0 });
    const max = this.max(personaId);
    if (st.turnsToday >= max) return `Not sent: this persona reached its ${max} unattended turns for today (unattended.maxTurnsPerDay).`;
    st.turnsToday++;
    await this.save(personaId);
    return null;
  }

  async setPaused(personaId: string, paused: boolean) {
    (await this.load(personaId)).paused = paused;
    await this.save(personaId);
  }

  async info(personaId: string): Promise<TriggersInfo> {
    const cfg = this.d.personas.get(personaId)?.config;
    const st = await this.load(personaId);
    if (st.day !== today()) Object.assign(st, { day: today(), turnsToday: 0 });
    const now = new Date();
    const triggers: TriggerStatus[] = [];
    for (const tr of await this.triggers(personaId)) {
      const t = this.ts(st, tr.name);
      let next: Date | null;
      let summary: string;
      if (isWatch(tr.on)) {
        const every = t.lastRun ? new Date(t.lastRun).getTime() + intervalMs(tr.on.every) : now.getTime();
        next = new Date(Math.max(every, t.retryAt ? new Date(t.retryAt).getTime() : 0));
        const scopes = tr.on.forEach ? (await this.scopes(personaId, tr.on)).length : 0;
        summary = tr.run ? `Runs ${tr.run.playbook} for each new item · every ${tr.on.every}` : `Every ${tr.on.every}${tr.on.forEach ? ` · watching ${scopes} tracked ${tr.on.forEach.tracker.kind ?? "item"}${scopes === 1 ? "" : "s"}` : ""}`;
      } else {
        const s = tr.on;
        next = s.once ? (t.lastRun ? null : new Date(s.once.replace(" ", "T"))) : s.every ? (t.lastRun ? new Date(new Date(t.lastRun).getTime() + intervalMs(s.every)) : null) : nextSlot(s, now);
        summary = tr.run ? `Runs ${tr.run.playbook} · ${scheduleSummary(s)}` : scheduleSummary(s);
      }
      triggers.push({ name: tr.name, type: isWatch(tr.on) ? "watcher" : "schedule", summary, lastRun: t.lastRun, nextRun: st.paused ? null : (next?.toISOString() ?? null), lastError: t.lastError, failures: t.failures, firedToday: t.firedToday });
    }
    return { paused: st.paused, triggers, turnsToday: st.turnsToday, maxTurnsPerDay: cfg?.unattended.maxTurnsPerDay ?? 30 };
  }
}
