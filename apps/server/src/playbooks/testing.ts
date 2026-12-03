// Running a playbook against fakes: `swan playbook test` and the repository's tests. Commands,
// agents, approvals and other playbooks answer from a script; time is virtual (a sleep of a week
// takes no time). A run's record.jsonl can be the script too, so a real run becomes a fixture.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Decision, RunStatus, RunSummary } from "@ph/shared";
import { nowIso, randomId, wildcardMatch } from "../util.js";
import { HostError } from "./engine.js";
import { goalOf } from "./goal.js";
import { limitsOf, PlaybookRun, TemporaryError, type AgentRequest, type CommandRequest, type Reply, type RunEnv } from "./runner.js";
import { parsePlaybook, runKey, type Playbook } from "./source.js";
import { withDefaults } from "./spec.js";
import { RunFiles, type RecordEntry } from "./store.js";

/** One scripted answer. The first unused fake whose pattern matches answers; `repeat` keeps it for later calls. */
export interface Fake {
  run?: string; // a glob over the command line
  agent?: string; // a glob over the prompt
  approve?: string; // a glob over the question
  ask?: string; // a glob over what it asks (ask(), an agent's question, "… still failing after 5 tries"): answered with option and comment
  option?: string;
  comment?: string;
  unanswered?: boolean; // ask() with a timeout: nobody answers
  stages?: string[]; // agent: the stages it sets
  asks?: { question: string; options: string[] }; // agent: what it asks the user before it answers
  playbook?: string; // a name
  stdout?: string;
  json?: unknown; // stdout as JSON
  stderr?: string;
  code?: number;
  output?: unknown; // the agent's answer
  answer?: boolean; // approve()
  status?: RunStatus; // playbook()
  value?: unknown;
  reason?: string;
  denied?: boolean; // the command's approval is refused
  temporary?: string; // fails with an error that pauses the run
  paused?: string; // a glob over why it paused (a temporary error, a limit, an error in a goal): the user resumes it
  repeat?: boolean;
  fn?: (req: unknown) => unknown; // from a .ts or .mjs test file: compute the answer
}

export interface TestCase {
  name: string;
  inputs?: Record<string, unknown>;
  state?: Record<string, unknown>;
  fakes?: Fake[];
  record?: RecordEntry[]; // a real run's record: answers in order, exactly
  decisions?: Decision[][]; // what decisions() returns, call by call
  comments?: string[]; // what the user said on the run's page before it started
  away?: boolean; // nobody at Swan: when-present approvals follow whenAway
  origin?: RunSummary["origin"]["kind"];
  spend?: { week: number | null; total: number | null };
  start?: string; // the virtual clock's start (ISO)
  expect?: {
    status?: RunStatus;
    detail?: string; // a glob over how it ended
    result?: unknown;
    calls?: string[]; // globs, in order (other calls may come between)
    notify?: string[];
    suggest?: string[];
    state?: Record<string, unknown>;
    iterations?: number;
    stages?: string[]; // a goal's stages at the end, as "name: status"
  };
}

export interface TestOutcome {
  name: string;
  status: RunStatus;
  detail: string;
  result: unknown;
  calls: string[]; // "run <line>", "agent <prompt>", "fix <check>", "ask <question>", "approve <question>", "playbook <name>", "paused <why>"
  notifications: string[];
  suggestions: string[];
  state: Record<string, unknown> | null;
  iterations: number;
  stages: string[];
  failures: string[]; // expectations that didn't hold
}

const firstLine = (s: string) => s.split("\n")[0]!.slice(0, 200);

function equal(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Run one case to its end against fakes. */
export async function runCase(pb: Playbook, c: TestCase): Promise<TestOutcome> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "swan-playbook-test-"));
  const calls: string[] = [];
  const notifications: string[] = [];
  const suggestions: string[] = [];
  const failures: string[] = [];
  const used = new Set<Fake>();
  let clock = c.start ? Date.parse(c.start) : Date.parse("2026-01-05T09:00:00Z");
  const timers: { t: number; fire: () => void }[] = [];
  const recorded = c.record ? [...c.record].filter((e) => e.done) : null;
  let decisionCalls = 0;

  const take = (kind: "run" | "agent" | "ask" | "approve" | "playbook" | "paused", text: string): Fake | null => {
    for (const f of c.fakes ?? []) {
      const pat = f[kind];
      if (pat === undefined || (used.has(f) && !f.repeat)) continue;
      if (kind === "playbook" ? pat === text : wildcardMatch(text, pat)) {
        used.add(f);
        return f;
      }
    }
    return null;
  };
  const fromRecord = (kind: string, line?: string) => {
    if (!recorded) return undefined;
    const i = recorded.findIndex((e) => e.kind === kind && (line === undefined || (e.input as { line?: string })?.line === line));
    if (i < 0) return undefined;
    const [e] = recorded.splice(i, 1);
    if (e!.error) throw new HostError(e!.error.name as HostError["kind"], e!.error.message, e!.error.extra);
    return { value: e!.result };
  };
  const answer = async (f: Fake, req: unknown) => (f.fn ? await f.fn(req) : undefined);

  const env: RunEnv = {
    async command(r: CommandRequest) {
      calls.push(`run ${r.line}`);
      const rec = fromRecord("run", r.line);
      if (rec) return rec.value as { code: number; stdout: string; stderr: string };
      const f = take("run", r.line);
      if (!f) throw new Error(`no fake for run \`${r.line}\``);
      if (f.temporary) throw new TemporaryError(f.temporary);
      const refused = f.denied || (r.approval === "when-present" && c.away && r.whenAway === "deny");
      if (refused) throw new HostError("ApprovalError", `Not approved: ${r.line}`);
      r.started();
      const computed = (await answer(f, r)) as { code?: number; stdout?: string; stderr?: string } | string | undefined;
      if (typeof computed === "string") return { code: 0, stdout: computed, stderr: "" };
      const stdout = computed?.stdout ?? (f.json !== undefined ? JSON.stringify(f.json) : (f.stdout ?? ""));
      return { code: computed?.code ?? f.code ?? 0, stdout, stderr: computed?.stderr ?? f.stderr ?? "" };
    },
    async agent(r: AgentRequest) {
      calls.push(r.followUp ? `fix ${/and "(.*?)" fails/.exec(r.followUp)?.[1] ?? ""}` : `agent ${firstLine(r.prompt)}`);
      const rec = fromRecord("agent");
      let value: unknown;
      if (rec) value = r.keep ? (rec.value as { value: unknown }).value : rec.value;
      else {
        const f = take("agent", r.prompt);
        if (!f) throw new Error(`no fake for agent "${firstLine(r.prompt)}"`);
        if (f.temporary) throw new TemporaryError(f.temporary);
        if (f.stages) r.goal?.setStages(f.stages);
        const said = f.asks ? await r.goal?.ask(f.asks) : undefined;
        value = f.fn ? await f.fn({ prompt: r.prompt, sees: r.sees, followUp: r.followUp, notes: r.notes, said }) : f.output;
      }
      const bad = r.validate(value);
      if (bad) throw new HostError("OutputError", `the agent's answer doesn't match output: ${bad}`);
      return { value, turns: 1 };
    },
    async approve(r) {
      calls.push(`approve ${firstLine(r.question)}`);
      const rec = fromRecord("approve");
      if (rec) return true;
      const f = take("approve", r.question);
      if (!f) throw new Error(`no fake for approve "${firstLine(r.question)}"`);
      return f.answer ?? true;
    },
    async reply(n) {
      calls.push(`ask ${firstLine(n.what)}`);
      const rec = n.kind === "ask" ? fromRecord("ask") : undefined;
      if (rec) return rec.value as Reply | null;
      const f = take("ask", n.what);
      if (!f) throw new Error(`no fake for ask "${firstLine(n.what)}"`);
      if (f.unanswered) return null;
      const computed = (await answer(f, n)) as Reply | undefined;
      return computed ?? { ...(f.option !== undefined ? { option: f.option } : {}), ...(f.comment !== undefined ? { comment: f.comment } : {}) };
    },
    onPause: (what) => {
      calls.push(`paused ${firstLine(what)}`);
      return !!take("paused", what);
    },
    async notify(text) {
      notifications.push(text);
    },
    async suggest(s) {
      suggestions.push(s.title);
      return randomId("sg_", 4);
    },
    async decisions() {
      return c.decisions?.[decisionCalls++] ?? [];
    },
    async playbook(name) {
      calls.push(`playbook ${name}`);
      const f = take("playbook", name);
      if (!f) throw new Error(`no fake for playbook ${name}`);
      return { status: f.status ?? "done", value: f.value, reason: f.reason };
    },
    spend: () => c.spend ?? { week: 0, total: 0 },
    now: () => clock,
    async wait(t, signal) {
      if (signal.aborted) throw new Error("aborted");
      if (t > clock) clock = t;
      for (const x of timers.filter((x) => x.t <= clock)) {
        timers.splice(timers.indexOf(x), 1);
        x.fire();
      }
    },
    timer(t, signal) {
      return new Promise<void>((res, rej) => {
        if (t <= clock) return res();
        const x = { t, fire: () => res() };
        timers.push(x);
        signal.addEventListener("abort", () => {
          const i = timers.indexOf(x);
          if (i >= 0) timers.splice(i, 1);
          rej(new Error("aborted"));
        }, { once: true });
      });
    },
  };
  const inputs = withDefaults(pb.inputs, c.inputs ?? {}, "inputs");
  const started = new Date(clock).toISOString();
  const summary: RunSummary = {
    id: randomId("run_", 4),
    personaId: "test",
    playbook: pb.meta.name,
    kind: "playbook",
    key: runKey(pb, inputs),
    inputs,
    hash: pb.hash,
    version: 1,
    status: "queued",
    origin: { kind: c.origin ?? "hand", label: "test" },
    sessionId: "test",
    startedAt: started,
    updatedAt: started,
    iterations: 0,
    turnsUsed: 0,
    usdWeek: 0,
    usdTotal: 0,
    limits: limitsOf(pb),
    ...(pb.meta.goal ? { goal: goalOf(pb, inputs) } : {}),
  };
  const files = new RunFiles(dir);
  await files.ensure();
  if (c.state) await files.saveState({ n: 0, state: withDefaults(pb.state, c.state, "state"), at: nowIso(), hash: pb.hash, edits: [] });
  const run = new PlaybookRun(summary, files, env, {
    changed: () => {},
    stepsChanged: () => {},
    latest: async () => null,
    version: async () => pb,
  });
  if (c.comments) await files.saveComments(c.comments.map((text) => ({ text, at: started })));
  try {
    await run.start();
  } finally {
    await files.flush();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
  const d = run.detail();
  const out: TestOutcome = {
    name: c.name,
    status: run.summary.status,
    detail: run.summary.statusDetail ?? "",
    result: run.summary.result ?? null,
    calls,
    notifications,
    suggestions,
    state: d.state,
    iterations: run.summary.iterations,
    stages: run.summary.goal?.stages.map((s) => `${s.name}: ${s.status}`) ?? [],
    failures,
  };
  const e = c.expect ?? {};
  if (e.status && out.status !== e.status) failures.push(`status: expected ${e.status}, got ${out.status} (${out.detail})`);
  if (e.detail !== undefined && !wildcardMatch(out.detail, e.detail)) failures.push(`ended with "${out.detail}", expected "${e.detail}"`);
  if (e.result !== undefined && !equal(out.result, e.result)) failures.push(`result: expected ${JSON.stringify(e.result)}, got ${JSON.stringify(out.result)}`);
  const inOrder = (what: string, got: string[], want: string[] | undefined) => {
    if (!want) return;
    let i = 0;
    for (const w of want) {
      while (i < got.length && !wildcardMatch(got[i]!, w)) i++;
      if (i >= got.length) {
        failures.push(`${what}: no "${w}" (in order) among ${JSON.stringify(got)}`);
        return;
      }
      i++;
    }
  };
  inOrder("calls", calls, e.calls);
  inOrder("notify", notifications, e.notify);
  inOrder("suggest", suggestions, e.suggest);
  if (e.state && !equal(out.state, { ...out.state, ...e.state })) failures.push(`state: expected ${JSON.stringify(e.state)} in ${JSON.stringify(out.state)}`);
  if (e.stages && !equal(out.stages, e.stages)) failures.push(`stages: expected ${JSON.stringify(e.stages)}, got ${JSON.stringify(out.stages)}`);
  if (e.iterations !== undefined && out.iterations !== e.iterations) failures.push(`iterations: expected ${e.iterations}, got ${out.iterations}`);
  return out;
}

/** A test file: JSON ({ playbook?, cases }) or a .ts/.mjs module whose default export is that object. */
export async function loadTestFile(file: string): Promise<{ playbook?: string; cases: TestCase[] }> {
  if (/\.(json)$/.test(file)) return JSON.parse(await fs.readFile(file, "utf8")) as { playbook?: string; cases: TestCase[] };
  const mod = (await import(path.resolve(file))) as { default?: { playbook?: string; cases: TestCase[] } };
  if (!mod.default?.cases) throw new Error(`${file}: the default export needs { cases: [...] }`);
  return mod.default;
}

/** `swan playbook test <playbook.ts> [<tests>]`: the tests default to <name>.test.json or .test.ts next to it. */
export async function testPlaybookFile(pbFile: string, testFile?: string): Promise<TestOutcome[]> {
  const pb = await parsePlaybook(await fs.readFile(pbFile, "utf8"));
  let tf = testFile;
  if (!tf) {
    const base = pbFile.replace(/\.ts$/, "");
    for (const ext of [".test.json", ".test.ts", ".test.mjs"]) {
      try {
        await fs.access(base + ext);
        tf = base + ext;
        break;
      } catch {
        // next
      }
    }
  }
  if (!tf) throw new Error(`no tests for ${pbFile}: write ${pbFile.replace(/\.ts$/, ".test.json")} (see docs/design/playbooks.md, "Testing")`);
  const t = await loadTestFile(tf);
  const out: TestOutcome[] = [];
  for (const c of t.cases) out.push(await runCase(pb, c));
  return out;
}
