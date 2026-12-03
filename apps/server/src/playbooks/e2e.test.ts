// End to end: the real server (workspace runtime, so no Podman; a temporary PH_HOME and free ports)
// with the scripted fake model. A playbook runs a command and an agent step whose tool calls go
// through the persona's rules, and an agent starts a playbook with run_playbook.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { promises as fs, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatItem, GoalWaits, RunDetail, RunSummary, SessionSummary, Suggestion } from "@ph/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const server = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const tsx = path.join(server, "node_modules", ".bin", "tsx");
const home = process.env.PH_HOME!;
const procs: ChildProcess[] = [];
let base = "";
let token = "";
let repo = "";

const freePort = () =>
  new Promise<number>((res) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => res(p));
    });
  });

async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  const r = await fetch(base + url, { method, headers: { "x-ph-token": token, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${url}: ${r.status} ${text}`);
  return JSON.parse(text) as T;
}

async function until<T>(fn: () => Promise<T | undefined | null | false>, what: string, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const DEMO = `export const meta = { name: "e2e-demo", description: "Greets, then has an agent check", inputs: { who: "string = world" } };
const hi = await run\`echo hello \${inputs.who}\`.text();
const a = await agent({ prompt: "pb-step-check: check things", sees: { hi }, output: { healthy: "boolean", summary: "string" } });
await notify(\`checked: \${a.summary}\`);
return { hi, healthy: a.healthy };
`;
const MUTE = `export const meta = { name: "e2e-mute" };
try { await agent({ prompt: "pb-step-mute", output: { ok: "boolean" } }); } catch (e) { return e.name; }
`;
const ON = `export const meta = { name: "e2e-on", inputs: { who: "string" }, on: [{ name: "nightly", at: "02:00", inputs: { who: "the night shift" } }] };
return (await run\`echo hello \${inputs.who}\`.text());
`;
const ACCEPT = `export const meta = { name: "e2e-accept", on: [{ name: "nightly", at: "02:00" }] };
const rm = () => run\`rm -rf /tmp/swan-e2e-nothing\`.then(() => "ran", (e) => e.name);
const before = await rm();
await suggest({ title: "Clean up?", actions: ["accept", "dismiss"] });
for (;;) {
  const [d] = await decisions();
  if (d) return { before, after: await rm() };
  await sleep("4h");
}
`;
const GOAL = `export const meta = { name: "ticket-to-mr", inputs: { ticket: "string" }, goal: { from: "ticket", stages: ["Plan", "...", "MR"], repo: "." } };
await stage("Plan", { title: "Write the word" });
const plan = await agent({ prompt: "goal-plan: plan it", output: { text: "string" } });
const a = await ask("Approve the plan", { detail: plan.text, options: ["Approve plan", "Send back"] });
let s;
const did = [];
while ((s = await nextStage())) {
  const r = await agent({ prompt: "goal-build: do it", sees: { s }, output: { summary: "string" }, as: "builder", check: { content: () => run\`grep -x right out.txt\` }, tries: 3 });
  did.push([s, r.summary]);
}
const again = await agent({ as: "builder", prompt: "pb-step-check: look it over", output: { healthy: "boolean", summary: "string" } });
await run\`git add -A\`;
await run\`git -c user.name=a -c user.email=a@b.c commit -qm done\`;
await stage("MR", { link: "https://gitlab.example.com/a/b/-/merge_requests/7" });
const said = await comments();
await waiting("Ines to approve");
while (!(await comments()).length) await sleep("4h");
return { answer: a, did, said, again: again.summary };
`;
const LEFT = `export const meta = { name: "left-behind", inputs: { ticket: "string" }, goal: { from: "ticket", repo: "." } };
await run\`echo started\`;
const v = await run\`cat version.txt\`.text();
return v;
`;
const ASKS = `export const meta = { name: "e2e-asks" };
await run\`rm -rf /tmp/swan-e2e-nothing\`;
return "ran";
`;

beforeAll(async () => {
  const [port, proxyPort, modelPort] = await Promise.all([freePort(), freePort(), freePort()]);
  await fs.mkdir(path.join(home, "personas"), { recursive: true });
  await fs.mkdir(path.join(home, "skills"), { recursive: true });
  await fs.writeFile(path.join(home, "secrets.yaml"), "{}\n");
  await fs.writeFile(
    path.join(home, "config.yaml"),
    `port: ${port}\nproxyPort: ${proxyPort}\nruntime: { type: workspace }\nawayAfterSeconds: 0\nproviders:\n  fake: { type: openai, baseURL: "http://127.0.0.1:${modelPort}/v1" }\ndefaultModel: { provider: fake, id: scripted }\nconnections: {}\n`,
  );
  await fs.writeFile(
    path.join(home, "personas", "e2e.yaml"),
    `name: E2E\nmodel: { provider: fake, id: scripted }\nmemory: { autoBrief: false, autoDream: false }\nschedules:\n  - { name: morning, every: 1d, prompt: "pb-morning please" }\npermissions:\n  default: ask\n  allow: ["bash(echo *)", "run_playbook(e2e-*)"]\n  deny: ["run_playbook(forbidden)"]\n`,
  );
  repo = await fs.mkdtemp(path.join(os.tmpdir(), "swan-goal-repo-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=a", "-c", "user.email=a@b.c", ...args]);
  git("init", "-q", "-b", "main");
  await fs.writeFile(path.join(repo, "README"), "hi\n");
  git("add", "-A");
  git("commit", "-qm", "first");
  await fs.writeFile(
    path.join(home, "personas", "goals.yaml"),
    `name: Goals\nmodel: { provider: fake, id: scripted }\nmemory: { autoBrief: false, autoDream: true }\nfolders:\n  - { path: ${JSON.stringify(repo)}, mode: rw }\npermissions:\n  default: ask\n  allow: [write_file, "bash(grep *)", "bash(git *)", "bash(echo *)", "bash(cat *)"]\n`,
  );
  const env = { ...process.env, PH_HOME: home, FAKE_MODEL_PORT: String(modelPort) };
  procs.push(spawn(tsx, ["scripts/fake-model.ts"], { cwd: server, env, stdio: "ignore" }));
  const srv = spawn(tsx, ["src/index.ts"], { cwd: server, env, stdio: ["ignore", "pipe", "pipe"] });
  procs.push(srv);
  let log = "";
  srv.stdout!.on("data", (d) => (log += d));
  srv.stderr!.on("data", (d) => (log += d));
  base = `http://127.0.0.1:${port}`;
  await until(async () => /API on/.test(log), `the server to start:\n${log}`, 60_000);
  token = (await fs.readFile(path.join(home, "api-token"), "utf8")).trim();
  await until(async () => (await api<{ available: boolean }>("GET", "/api/runtime")).available, "the workspace runtime");
  for (const [name, src] of [["e2e-demo", DEMO], ["e2e-mute", MUTE], ["e2e-asks", ASKS], ["e2e-on", ON], ["e2e-accept", ACCEPT]]) await api("PUT", `/api/personas/e2e/playbooks/${name}`, { source: src });
  await api("PUT", "/api/personas/goals/playbooks/ticket-to-mr", { source: GOAL });
  await api("PUT", "/api/personas/goals/playbooks/left-behind", { source: LEFT });
}, 90_000);

afterAll(() => {
  for (const p of procs) p.kill("SIGTERM");
  if (repo) rmSync(repo, { recursive: true, force: true });
});

const finished = (id: string) => until(async () => {
  const d = await api<RunDetail>("GET", `/api/runs/${id}`);
  return ["done", "failed", "stopped"].includes(d.run.status) ? d : null;
}, `run ${id} to end`);

describe("playbooks end to end", () => {
  it("runs a command and an agent step with typed output, through the persona's rules", async () => {
    const list = await api<{ name: string; trust: string }[]>("GET", "/api/playbooks?personaId=e2e");
    expect(list.map((p) => [p.name, p.trust])).toEqual([["e2e-accept", "approved"], ["e2e-asks", "approved"], ["e2e-demo", "approved"], ["e2e-mute", "approved"], ["e2e-on", "approved"]]);
    const r = await api<RunSummary>("POST", "/api/personas/e2e/playbooks/e2e-demo/run", { inputs: { who: "Grace Hopper" } });
    const d = await finished(r.id);
    expect(d.run.status).toBe("done");
    expect(d.run.result).toEqual({ hi: "hello Grace Hopper", healthy: true });
    const steps = d.iterations.flatMap((i) => i.steps);
    expect(steps.map((s) => s.kind)).toEqual(["run", "agent", "notify"]);
    expect(steps[0]!.label).toBe("echo hello 'Grace Hopper'");
    // The agent step is the usual agent card, its command nested under it.
    const agentItem = d.items.find((it): it is Extract<ChatItem, { kind: "tool_call" }> => it.kind === "tool_call" && it.name === "agent")!;
    expect(agentItem.status).toBe("done");
    const nested = d.items.filter((it) => it.kind === "tool_call" && it.parentId === agentItem.id).map((it) => (it as { name: string }).name);
    expect(nested).toEqual(["bash", "result"]);
    // Not in the conversation list.
    const convs = await api<SessionSummary[]>("GET", "/api/sessions?personaId=e2e");
    expect(convs.some((c) => c.id === d.run.sessionId)).toBe(false);
  });

  it("fails an agent step that never answers, after one retry", async () => {
    const r = await api<RunSummary>("POST", "/api/personas/e2e/playbooks/e2e-mute/run", {});
    const d = await finished(r.id);
    expect(d.run.result).toBe("OutputError");
  });

  it("asks for a command the rules ask about, and runs it once allowed", async () => {
    const r = await api<RunSummary>("POST", "/api/personas/e2e/playbooks/e2e-asks/run", {});
    const card = await until(async () => (await api<RunDetail>("GET", `/api/runs/${r.id}`)).approvals[0], "the approval card");
    expect(card.inputPreview).toBe("rm -rf /tmp/swan-e2e-nothing");
    await api("POST", `/api/sessions/${card.sessionId}/approvals/${card.toolUseId}`, { decision: "allow" });
    expect((await finished(r.id)).run.result).toBe("ran");
  });

  it("lets an agent start a playbook with run_playbook, per the persona's rules by name", async () => {
    const { session } = await api<{ session: SessionSummary }>("GET", "/api/personas/e2e/conversation");
    await api("POST", `/api/sessions/${session.id}/messages`, { text: "pb-run-demo please" });
    const items = await until(async () => {
      const s = await api<{ session: SessionSummary; items: ChatItem[] }>("GET", `/api/sessions/${session.id}`);
      return s.items.some((it) => it.kind === "assistant_text" && it.text.includes("The playbook finished")) ? s.items : null;
    }, "the conversation to finish");
    const call = items.find((it): it is Extract<ChatItem, { kind: "tool_call" }> => it.kind === "tool_call" && it.name === "run_playbook")!;
    expect(call.status).toBe("done");
    expect(call.output).toMatch(/of e2e-demo done/);
    expect(call.output).toContain('"hi":"hello Ada"');
    await api("POST", `/api/sessions/${session.id}/messages`, { text: "pb-run-forbidden" });
    const denied = await until(async () => {
      const s = await api<{ items: ChatItem[] }>("GET", `/api/sessions/${session.id}`);
      return s.items.find((it): it is Extract<ChatItem, { kind: "tool_call" }> => it.kind === "tool_call" && it.name === "run_playbook" && it.status === "denied");
    }, "the denied call");
    expect(denied.denyReason).toContain("run_playbook(forbidden)");
  });

  it("makes a schedule's prompt a run like any other, under the unattended rules", async () => {
    await api("POST", "/api/personas/e2e/triggers/morning/run");
    const run = await until(async () => (await api<RunSummary[]>("GET", "/api/runs?all=1")).find((r) => r.playbook === "schedule morning" && r.status === "done"), "the schedule's run");
    expect(run).toMatchObject({ kind: "playbook", version: 0, origin: { kind: "schedule" }, result: "The disk is full: rm was refused." });
    const d = await api<RunDetail>("GET", `/api/runs/${run.id}`);
    expect(d.items.find((it) => it.kind === "tool_call" && it.name === "bash")).toMatchObject({ status: "denied", denyReason: expect.stringMatching(/unattended run/) });
    const convs = await api<SessionSummary[]>("GET", "/api/sessions?personaId=e2e");
    expect(convs.some((c) => c.id === run.sessionId || c.trigger)).toBe(false);
  });

  it("starts a playbook from its meta.on schedule, from its approved version only", async () => {
    const info = await api<{ triggers: { name: string; summary: string }[] }>("GET", "/api/personas/e2e/triggers");
    expect(info.triggers.map((t) => t.name)).toContain("e2e-on.nightly");
    await api("POST", "/api/personas/e2e/triggers/e2e-on.nightly/run");
    const run = await until(async () => (await api<RunSummary[]>("GET", "/api/runs?all=1")).find((r) => r.playbook === "e2e-on" && r.status === "done"), "the playbook's run");
    expect(run).toMatchObject({ result: "hello the night shift", origin: { kind: "schedule", label: "schedule e2e-on.nightly" } });
    // A trigger added outside Swan doesn't count until approved.
    const file = path.join(home, "personas", "e2e", "playbooks", "e2e-on.ts");
    await fs.writeFile(file, ON.replace('on: [{ name: "nightly"', 'on: [{ name: "sneaky", every: "1m", inputs: { who: "x" } }, { name: "nightly"'));
    const after = await api<{ triggers: { name: string }[] }>("GET", "/api/personas/e2e/triggers");
    expect(after.triggers.map((t) => t.name)).not.toContain("e2e-on.sneaky");
  });

  it("refuses what would ask in a schedule's run, and asks once the user accepts its suggestion", async () => {
    await api("POST", "/api/personas/e2e/triggers/e2e-accept.nightly/run");
    const card = await until(async () => (await api<Suggestion[]>("GET", "/api/suggestions")).find((s) => s.playbook === "e2e-accept"), "the suggestion");
    await api("POST", `/api/suggestions/${card.id}`, { action: "accept" });
    const ask = await until(async () => (await api<RunDetail>("GET", `/api/runs/${card.runId}`)).approvals[0], "the approval card");
    await api("POST", `/api/sessions/${ask.sessionId}/approvals/${ask.toolUseId}`, { decision: "allow" });
    expect((await finished(card.runId)).run.result).toEqual({ before: "ApprovalError", after: "ran" });
  });

  it("pauses a goal at an error, tries again, and says which checkout it left", async () => {
    const { id } = await api<RunSummary>("POST", "/api/personas/goals/playbooks/left-behind/run", { inputs: { ticket: "Left 1" } });
    const paused = await until(async () => {
      const r = (await api<RunDetail>("GET", `/api/runs/${id}`)).run;
      return r.need ? r : null;
    }, "the pause");
    expect(paused).toMatchObject({ status: "paused", need: { kind: "paused", action: "Try again", what: expect.stringMatching(/cat version\.txt.*exited with 1/) } });
    const dir = paused.goal!.checkout!.path;
    expect(await api("POST", `/api/runs/${id}/changes`)).toEqual({ diff: null });
    await fs.writeFile(path.join(dir, "version.txt"), "1.2\n");
    // A file git doesn't know yet is in it, and stays unknown to git.
    expect(await api("POST", `/api/runs/${id}/changes`)).toMatchObject({ diff: { title: "Changes so far", fileCount: 1, additions: 1 } });
    expect(execFileSync("git", ["-C", dir, "status", "--porcelain"]).toString()).toBe("?? version.txt\n");
    await api("POST", `/api/runs/${id}/resume`);
    const d = await finished(id);
    expect(d.run).toMatchObject({ status: "done", result: "1.2" });
    expect(d.iterations.flatMap((i) => i.steps).filter((s) => s.label === "echo started")).toHaveLength(1);
    // The file isn't committed, so git keeps the checkout until the user says so.
    await until(async () => (await api<RunDetail>("GET", `/api/runs/${id}`)).run.goal!.checkout!.kept, "the kept checkout");
    expect((await api<RunSummary>("DELETE", `/api/runs/${id}/checkout`)).goal!.checkout).toMatchObject({ kept: false });
    await expect(fs.access(dir)).rejects.toThrow();
    expect(execFileSync("git", ["-C", repo, "branch", "--list", "left-1"]).toString()).toContain("left-1");
    await expect(api("DELETE", `/api/runs/${id}/checkout`)).rejects.toThrow(/no checkout/);
  });

  it("takes a goal from its ticket to the end: plan, the agent's stages, checks, a checkout of its own", async () => {
    const pb = (await api<{ name: string; goal?: { from: string } }[]>("GET", "/api/playbooks?personaId=goals")).find((p) => p.name === "ticket-to-mr");
    expect(pb!.goal).toEqual({ from: "ticket" });
    const { id } = await api<RunSummary>("POST", "/api/personas/goals/playbooks/ticket-to-mr/run", { inputs: { ticket: "PROJ-7" } });
    const run = async () => (await api<RunDetail>("GET", `/api/runs/${id}`)).run;
    const when = async (ok: (r: RunSummary) => unknown, what: string) => {
      for (let i = 0; i < 120; i++) {
        const r = await run();
        if (ok(r)) return r;
        if (["failed", "done"].includes(r.status)) break;
        await new Promise((res) => setTimeout(res, 100));
      }
      throw new Error(`no ${what}: ${JSON.stringify(await api<RunDetail>("GET", `/api/runs/${id}`)).slice(-6000)}`);
    };
    const need = (kind: string) => when((r) => r.need?.kind === kind, `need of kind ${kind}`);

    const plan = await need("ask");
    expect(plan.goal).toMatchObject({ title: "Write the word", checkout: { branch: "proj-7" } });
    expect(plan.goal!.stages.map((s) => `${s.name}:${s.status}`)).toEqual(["Plan:current", "Word:todo", "MR:todo"]);
    expect(plan.need).toMatchObject({ what: "Approve the plan", detail: "Write **right** into `out.txt`.", options: ["Approve plan", "Send back"] });
    await api("POST", `/api/runs/${id}/reply`, { need: plan.need!.id, option: "Approve plan" });

    // The agent's own question, then a check that fails once.
    const q = await need("question");
    expect(q.need).toMatchObject({ what: "Which word?", options: ["right", "wrong"] });
    await api("POST", `/api/runs/${id}/comment`, { text: "keep it short" });
    await api("POST", `/api/runs/${id}/reply`, { need: q.need!.id, option: "right" });
    const mr = await when((r) => r.waitingOn, "waiting for the MR");
    expect(mr).toMatchObject({ waitingOn: { what: "Ines to approve" }, goal: { link: { label: "!7" } } });
    const steps = (await api<RunDetail>("GET", `/api/runs/${id}`)).iterations.flatMap((i) => i.steps);
    expect(steps.some((s) => s.kind === "agent" && s.label === "Fix content (try 2 of 3)")).toBe(true);

    // Both tries in one context, with what the user said; the work is on a branch, beside the user's checkout.
    const dir = path.join(home, "playbooks", "runs", id);
    const contexts = async () => (await fs.readdir(dir)).filter((f) => f.startsWith("ctx_"));
    const ctx = (await Promise.all((await contexts()).map((f) => fs.readFile(path.join(dir, f), "utf8")))).find((t) => t.includes("goal-build: do it")) ?? "";
    for (const s of ["goal-build: do it", "The user chose: right.", "keep it short", '\\"content\\" fails', "pb-step-check: look it over"]) expect(ctx, s).toContain(s);
    const checkout = mr.goal!.checkout!.path;
    expect(await fs.realpath(checkout)).toBe(path.join(await fs.realpath(repo), ".swan", "goals", "proj-7"));
    await expect(fs.access(path.join(repo, "out.txt"))).rejects.toThrow();
    expect(execFileSync("git", ["-C", repo, "status", "--porcelain"]).toString()).toBe("");

    await api("POST", `/api/runs/${id}/comment`, { text: "merged" });
    const d = await finished(id);
    expect(d.run.result).toEqual({ answer: { option: "Approve plan" }, did: [["Word", "fixed"]], said: [], again: "all good" });
    await until(async () => !(await contexts()).length, "the kept contexts to go");
    await until(async () => fs.access(checkout).then(() => false, () => true), "the checkout to go");
    expect(execFileSync("git", ["-C", repo, "show", "proj-7:out.txt"]).toString()).toBe("right\n");
    // What the user said is consolidated into the persona's memory once the goal is over.
    await until(async () => (await api<unknown[]>("GET", "/api/personas/goals/memory")).length > 0, "the memory");
    const w = await api<GoalWaits>("GET", "/api/goals/waits?days=7");
    expect(w.rows.map((r) => [r.what, r.times])).toEqual(expect.arrayContaining([["Approve the plan", 1], ["Questions", 1]]));
  }, 60_000);
});
