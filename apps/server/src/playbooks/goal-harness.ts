// For the tests of goals.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RunSummary } from "@ph/shared";
import { goalOf } from "./goal.js";
import { limitsOf, PlaybookRun, type RunEnv } from "./runner.js";
import { parsePlaybook, type Playbook } from "./source.js";
import { RunFiles } from "./store.js";

export const GOAL = `{ name: "t", inputs: { ticket: "string" }, goal: { from: "ticket", stages: ["Plan", "...", "Review", "MR"] } }`;
export const pbOf = (body: string, meta = GOAL) => parsePlaybook(`export const meta = ${meta};\n${body}`);

/** A goal on a real RunFiles directory, with an environment the test steers: `make` again is a restart. */
export async function harness(body: string, env: Partial<RunEnv> = {}, meta = GOAL, origin: RunSummary["origin"]["kind"] = "hand") {
  const pb = await pbOf(body, meta);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "goal-run-"));
  const inputs = { ticket: "PROJ-1" };
  const ts = new Date().toISOString();
  const base: RunEnv = {
    command: async (r) => (r.started(), { code: 0, stdout: "", stderr: "" }),
    agent: async () => ({ value: { ok: true }, turns: 1 }),
    approve: async () => true,
    notify: async () => {},
    playbook: async () => ({ status: "done" }),
    spend: () => ({ week: 0, total: 0 }),
    now: () => Date.now(),
    wait: (t, signal) => new Promise((res, rej) => (t <= Date.now() ? res() : undefined, signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true }))),
    timer: (_t, signal) => new Promise((_res, rej) => signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true })),
    ...env,
  };
  const first: RunSummary = { id: "run_1", personaId: "p", playbook: "t", kind: "playbook", inputs, hash: pb.hash, version: 1, status: "queued", origin: { kind: origin, label: "x" }, sessionId: "s", startedAt: ts, updatedAt: ts, iterations: 0, turnsUsed: 0, usdWeek: 0, usdTotal: 0, limits: limitsOf(pb), goal: goalOf(pb, inputs) };
  let latest: Playbook | null = null;
  const make = async () => {
    const files = new RunFiles(dir);
    await files.ensure();
    await files.flush();
    const s = await files.loadSummary().catch(() => first);
    return new PlaybookRun(s, files, base, { changed: () => {}, stepsChanged: () => {}, latest: async () => latest, version: async (h) => (latest?.hash === h ? latest : pb) });
  };
  const until = async (cond: () => boolean, what: string) => {
    // By the clock, not a count of rounds: with every test file running at once a round takes longer than 5 ms.
    for (const end = Date.now() + 15_000; Date.now() < end; ) {
      if (cond()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  return { make, until, files: new RunFiles(dir), setLatest: (p: Playbook) => void (latest = p) };
}

