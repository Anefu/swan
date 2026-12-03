// Runs on disk: PH_HOME/playbooks/runs/<id>/ with run.json (the summary), record.jsonl (calls since
// the last checkpoint, appended), state.json (the last checkpoint), steps.json (the timeline), and
// the exact playbook versions runs are pinned to in PH_HOME/playbooks/versions/<hash>.ts.

import { promises as fs } from "node:fs";
import path from "node:path";
import type { RunIteration, RunSummary } from "@ph/shared";
import { paths } from "../settings.js";
import { errMsg, exists, log, writeFileAtomic } from "../util.js";

export interface RecordEntry {
  seq: number;
  kind: string;
  key: string;
  at: string;
  input?: unknown;
  done: boolean;
  phase?: "executing"; // a command or agent step that started its work (not just waiting for approval)
  result?: unknown;
  error?: { name: string; message: string; extra?: Record<string, unknown> };
  ref?: string; // agent: the name its context is kept under; playbook: the run it started
  next?: number; // calls made when it ended: those after it may have followed from its answer
  order?: number; // its answer was the nth: a replay gives them in this order, so parallel branches make the same calls again
  check?: boolean; // a command of one of an agent step's checks
  again?: string; // agent: why its last try failed, and the user said to try again
  wakeAt?: string; // sleep: when it ends, fixed when it starts
}

/** Something the user said on the run's page. */
export interface Comment {
  text: string;
  at: string;
  steered?: boolean; // the agent at work has it; dropped once that step ends
}

export interface SavedState {
  n: number; // checkpoints so far
  state: Record<string, unknown>;
  at: string;
  hash: string; // the version that saved it
  edits: { at: string; by: "user" }[];
}

const contextName = (ref: string) => {
  if (!/^ctx_[A-Za-z0-9]+$/.test(ref)) throw new Error("bad context name");
  return ref;
};

export const playbookDirs = {
  root: () => path.join(paths.home, "playbooks"),
  runs: () => path.join(paths.home, "playbooks", "runs"),
  versions: () => path.join(paths.home, "playbooks", "versions"),
};

/** Writes to one file in order: a later summary never lands before an earlier one. */
class Serial {
  private tail = Promise.resolve();
  run(fn: () => Promise<void>) {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch((e) => log.warn("playbooks", errMsg(e)));
    return this.tail;
  }
}

const queues = new Map<string, Record<"summary" | "record" | "steps" | "state" | "spend", Serial>>();

export class RunFiles {
  private summaryQ: Serial;
  private recordQ: Serial;
  private stepsQ: Serial;
  private stateQ: Serial;
  private spendQ: Serial;

  constructor(readonly dir: string) {
    // One queue per file, whichever RunFiles writes it.
    let q = queues.get(dir);
    if (!q) queues.set(dir, (q = { summary: new Serial(), record: new Serial(), steps: new Serial(), state: new Serial(), spend: new Serial() }));
    this.summaryQ = q.summary;
    this.recordQ = q.record;
    this.stepsQ = q.steps;
    this.stateQ = q.state;
    this.spendQ = q.spend;
  }

  private frozen = false;

  private f(name: string) {
    return path.join(this.dir, name);
  }

  /** Queue a write, unless the run was detached. */
  private w(q: Serial, fn: () => Promise<void>) {
    return this.frozen ? Promise.resolve() : q.run(fn);
  }

  /** Writes from now on are dropped: the run was detached (Swan stopping, or a test of a restart). */
  freeze() {
    this.frozen = true;
  }

  async ensure() {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
  }

  saveSummary(s: RunSummary) {
    const text = JSON.stringify(s, null, 1);
    return this.w(this.summaryQ, () => writeFileAtomic(this.f("run.json"), text, 0o600));
  }

  async loadSummary(): Promise<RunSummary> {
    return JSON.parse(await fs.readFile(this.f("run.json"), "utf8")) as RunSummary;
  }

  appendRecord(e: RecordEntry) {
    const line = JSON.stringify(e) + "\n";
    return this.w(this.recordQ, () => fs.appendFile(this.f("record.jsonl"), line, { mode: 0o600 }));
  }

  resetRecord() {
    return this.w(this.recordQ, () => writeFileAtomic(this.f("record.jsonl"), "", 0o600));
  }

  /** The record as it is now, in place of what was appended. */
  rewriteRecord(entries: RecordEntry[]) {
    this.truncated = 0;
    const text = entries.map((e) => JSON.stringify(e) + "\n").join("");
    return this.w(this.recordQ, () => writeFileAtomic(this.f("record.jsonl"), text, 0o600));
  }

  private truncated = 0;

  /** Entries at the end were dropped. A line says so; now and then the file is written anew, so polling doesn't grow it. */
  truncateRecord(entries: RecordEntry[]) {
    if (++this.truncated >= 200) return this.rewriteRecord(entries);
    const line = JSON.stringify({ truncate: entries.length }) + "\n";
    return this.w(this.recordQ, () => fs.appendFile(this.f("record.jsonl"), line, { mode: 0o600 }));
  }

  /** The record folded by seq: later lines for a seq replace earlier ones. */
  async loadRecord(): Promise<RecordEntry[]> {
    let text = "";
    try {
      text = await fs.readFile(this.f("record.jsonl"), "utf8");
    } catch {
      return [];
    }
    const bySeq = new Map<number, RecordEntry>();
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as RecordEntry | { truncate: number };
        if ("truncate" in e) for (const seq of [...bySeq.keys()].filter((n) => n >= e.truncate)) bySeq.delete(seq);
        else bySeq.set(e.seq, e);
      } catch {
        // a line cut short by a crash: the entry before it stands
      }
    }
    const out = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    // Only an unbroken run of entries from 0 is usable.
    const n = out.findIndex((e, i) => e.seq !== i);
    return n < 0 ? out : out.slice(0, n);
  }

  saveState(s: SavedState) {
    const text = JSON.stringify(s, null, 1);
    return this.w(this.stateQ, () => writeFileAtomic(this.f("state.json"), text, 0o600));
  }

  async loadState(): Promise<SavedState | null> {
    try {
      return JSON.parse(await fs.readFile(this.f("state.json"), "utf8")) as SavedState;
    } catch {
      return null;
    }
  }

  saveIterations(it: RunIteration[]) {
    const text = JSON.stringify(it);
    return this.w(this.stepsQ, () => writeFileAtomic(this.f("steps.json"), text, 0o600));
  }

  async loadIterations(): Promise<RunIteration[]> {
    try {
      return JSON.parse(await fs.readFile(this.f("steps.json"), "utf8")) as RunIteration[];
    } catch {
      return [];
    }
  }

  saveComments(c: Comment[]) {
    const text = JSON.stringify(c);
    return this.w(this.stateQ, () => writeFileAtomic(this.f("comments.json"), text, 0o600));
  }

  async loadComments(): Promise<Comment[]> {
    try {
      return JSON.parse(await fs.readFile(this.f("comments.json"), "utf8")) as Comment[];
    } catch {
      return [];
    }
  }

  /** An agent step's context, kept for another try after a failed check. */
  saveContext(ref: string, messages: unknown) {
    const text = JSON.stringify(messages);
    return this.w(this.stateQ, () => writeFileAtomic(this.f(`${contextName(ref)}.json`), text, 0o600));
  }

  async loadContext<T>(ref: string): Promise<T | null> {
    await this.stateQ.run(async () => {}); // what the last try saved has landed
    try {
      return JSON.parse(await fs.readFile(this.f(`${contextName(ref)}.json`), "utf8")) as T;
    } catch {
      return null;
    }
  }

  /** The run ended: nothing goes on in its agents' contexts. */
  dropContexts() {
    return this.w(this.stateQ, async () => {
      for (const f of await fs.readdir(this.dir)) if (f.startsWith("ctx_")) await fs.rm(path.join(this.dir, f), { force: true });
    });
  }

  saveSpend(s: { byDay: Record<string, number>; unpriced: boolean; credits?: number }) {
    // Days older than five weeks don't count towards the week; their total is kept as one entry.
    const keep = new Date(Date.now() - 35 * 86_400_000).toISOString().slice(0, 10);
    const old = Object.entries(s.byDay).filter(([d]) => d < keep);
    if (old.length) {
      for (const [d] of old) delete s.byDay[d];
      s.byDay["0000-00-00"] = (s.byDay["0000-00-00"] ?? 0) + old.reduce((n, [, v]) => n + v, 0);
    }
    const text = JSON.stringify(s);
    return this.w(this.spendQ, () => writeFileAtomic(this.f("spend.json"), text, 0o600));
  }

  async loadSpend(): Promise<{ byDay: Record<string, number>; unpriced: boolean; credits?: number; warned?: boolean }> {
    try {
      return JSON.parse(await fs.readFile(this.f("spend.json"), "utf8")) as { byDay: Record<string, number>; unpriced: boolean; credits?: number };
    } catch {
      return { byDay: {}, unpriced: false };
    }
  }

  /** Every write started so far has landed. */
  async flush() {
    await Promise.all([this.summaryQ, this.recordQ, this.stepsQ, this.stateQ, this.spendQ].map((q) => q.run(async () => {})));
  }

  async remove() {
    await fs.rm(this.dir, { recursive: true, force: true });
  }
}

export class RunStore {
  files(id: string) {
    return new RunFiles(path.join(playbookDirs.runs(), id));
  }

  async list(): Promise<RunSummary[]> {
    await fs.mkdir(playbookDirs.runs(), { recursive: true, mode: 0o700 });
    const out: RunSummary[] = [];
    for (const id of await fs.readdir(playbookDirs.runs())) {
      try {
        out.push(await this.files(id).loadSummary());
      } catch (e) {
        log.warn("playbooks", `skipping run ${id}: ${errMsg(e)}`);
      }
    }
    return out;
  }

  /** Keep the exact text a run is pinned to. */
  async saveVersion(hash: string, source: string) {
    const f = path.join(playbookDirs.versions(), `${hash}.ts`);
    if (await exists(f)) return;
    await fs.mkdir(playbookDirs.versions(), { recursive: true, mode: 0o700 });
    await writeFileAtomic(f, source, 0o600);
  }

  async loadVersion(hash: string): Promise<string> {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("bad playbook hash");
    return fs.readFile(path.join(playbookDirs.versions(), `${hash}.ts`), "utf8");
  }
}
