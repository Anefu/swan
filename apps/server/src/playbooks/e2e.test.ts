// End to end: the real server (workspace runtime, so no Podman; a temporary PH_HOME and free ports)
// with the scripted fake model. A playbook runs a command and an agent step whose tool calls go
// through the persona's rules, and an agent starts a playbook with run_playbook.
import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatItem, RunDetail, RunSummary, SessionSummary, Suggestion } from "@ph/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const server = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const tsx = path.join(server, "node_modules", ".bin", "tsx");
const home = process.env.PH_HOME!;
const procs: ChildProcess[] = [];
let base = "";
let token = "";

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
    `name: E2E\nmodel: { provider: fake, id: scripted }\nmemory: { autoBrief: false, autoDream: false }\nschedules:\n  - { name: morning, every: 1d, prompt: "codeblock please" }\npermissions:\n  default: ask\n  allow: ["bash(echo *)", "run_playbook(e2e-*)"]\n  deny: ["run_playbook(forbidden)"]\n`,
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
}, 90_000);

afterAll(() => {
  for (const p of procs) p.kill("SIGTERM");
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

  it("gives a schedule's turn a run of its own, with a page and no conversation", async () => {
    await api("POST", "/api/personas/e2e/triggers/morning/run");
    const run = await until(async () => (await api<RunSummary[]>("GET", "/api/runs?all=1")).find((r) => r.kind === "turn" && r.status === "done"), "the schedule's run");
    expect(run).toMatchObject({ playbook: "schedule morning", origin: { kind: "schedule" } });
    expect(run.statusDetail).toMatch(/pool size is now 10/);
    const d = await api<RunDetail>("GET", `/api/runs/${run.id}`);
    expect(d.items.some((it) => it.kind === "user" && it.trigger === "schedule morning")).toBe(true);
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
});
