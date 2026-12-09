import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChatItem, PendingApproval, PlanState, RunSummary } from "@ph/shared";
import { describe, expect, it, vi } from "vitest";
import { waitUntil } from "./host.js";
import { PlaybookLibrary, personaPlaybookDir } from "./library.js";
import { RunManager, RunRefused, type RunHosts } from "./manager.js";
import type { AgentRequest, CommandRequest, RunEnv } from "./runner.js";

const personas = (folders: string[] = []) => ({
  get: (id: string) => (id === "p" ? ({ id: "p", folders: folders.map((f) => ({ hostPath: f, mountPath: f, mode: "rw" })) } as never) : undefined),
  list: () => [{ id: "p" }] as never,
});

function fakeHosts(commands: (r: CommandRequest) => Promise<{ code: number; stdout: string; stderr: string }>) {
  const plans = new Map<string, PlanState | undefined>();
  const reports: string[] = [];
  const notes: string[] = [];
  const agents: AgentRequest[] = [];
  const forgotten: string[] = [];
  const kept = { value: false };
  let n = 0;
  const hosts: RunHosts = {
    createHost: () => `s_${++n}`,
    env: (run, extras): RunEnv => ({
      command: async (r) => {
        r.started();
        return commands(r);
      },
      agent: async (r) => (agents.push(r), { value: { summary: r.prompt.startsWith("quiet") ? "" : "All green" }, turns: 1 }),
      approve: async () => true,
      notify: async (t) => void notes.push(t),
      playbook: extras.playbook,
      spend: extras.spend,
      now: () => Date.now(),
      wait: waitUntil,
      timer: (_t, signal) => new Promise((_r, rej) => signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true })),
      plan: extras.plan,
    }),
    items: (): ChatItem[] => [],
    approvals: (): PendingApproval[] => [],
    report: (_s, title) => void reports.push(title),
    setPlan: (s, p) => void plans.set(s, p),
    notify: (_r: RunSummary, t: string) => void notes.push(t),
    idle: () => {},
    ended: async () => kept.value,
    changes: async () => null,
    removeCheckout: async () => {},
    forget: async (s) => void forgotten.push(s),
    started: () => {},
    remember: () => {},
  };
  return { hosts, plans, reports, notes, forgotten, kept, agents };
}

async function setup(commands = async (r: CommandRequest) => ({ code: 0, stdout: r.line, stderr: "" })) {
  const lib = new PlaybookLibrary(personas());
  const h = fakeHosts(commands);
  const m = new RunManager(lib, h.hosts);
  return { lib, m, ...h };
}

const ended = (m: RunManager, id: string) => m.waitFor(id);

describe("the playbook library", () => {
  it("runs only the version saved or approved in Swan", async () => {
    const lib = new PlaybookLibrary(personas());
    await lib.save("p", "hello", `export const meta = { name: "hello" };\nawait run\`echo hi\`;`);
    expect((await lib.list("p"))[0]).toMatchObject({ name: "hello", trust: "approved", source: "persona" });
    await expect(lib.runnable("p", "hello")).resolves.toBeTruthy();
    // Changed on disk, outside Swan (an agent's command in workspace mode could do this).
    const file = path.join(personaPlaybookDir("p"), "hello.ts");
    await fs.writeFile(file, `export const meta = { name: "hello" };\nawait run\`echo hi\`.approval("never");`);
    const s = (await lib.list("p"))[0]!;
    expect(s.trust).toBe("changed");
    await expect(lib.runnable("p", "hello")).rejects.toThrow(/changed outside Swan/);
    const src = await lib.source("p", "hello");
    expect(src.approved).toContain("echo hi`;");
    // Approving needs the hash the user reviewed.
    await expect(lib.approveFile("p", "hello", "0".repeat(64))).rejects.toThrow(/changed again/);
    await lib.approveFile("p", "hello", s.hash);
    expect((await lib.runnable("p", "hello")).version).toBe(2);
  });

  it("needs approval for a repo's playbook and for each new version of it", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "repo-"));
    await fs.mkdir(path.join(repo, ".swan", "playbooks"), { recursive: true });
    const f = path.join(repo, ".swan", "playbooks", "ship.ts");
    await fs.writeFile(f, `export const meta = { name: "ship" };\nawait run\`make\`;`);
    const lib = new PlaybookLibrary(personas([repo]));
    const s = (await lib.list("p")).find((x) => x.name === "ship")!;
    expect(s).toMatchObject({ source: "repo", trust: "new" });
    await expect(lib.runnable("p", "ship")).rejects.toThrow(/new version/);
    await lib.approveFile("p", "ship", s.hash);
    await expect(lib.runnable("p", "ship")).resolves.toBeTruthy();
    await fs.writeFile(f, `export const meta = { name: "ship" };\nawait run\`make deploy\`;`);
    await expect(lib.runnable("p", "ship")).rejects.toThrow(/changed outside Swan/);
    await expect(lib.save("p", "ship", `export const meta = { name: "ship" };`)).rejects.toThrow(/project repo/);
  });

  it("forgets a deleted persona's playbooks", async () => {
    const lib = new PlaybookLibrary(personas());
    await lib.save("p", "gone", `export const meta = { name: "gone" };`);
    await lib.removePersona("p");
    expect(await lib.list("p")).toEqual([]);
    await fs.mkdir(personaPlaybookDir("p"), { recursive: true });
    await fs.writeFile(path.join(personaPlaybookDir("p"), "gone.ts"), `export const meta = { name: "gone" };`);
    expect((await lib.list("p"))[0]!.trust).toBe("changed"); // a file put back later isn't approved
  });

  it("refuses a pinned version whose file was changed", async () => {
    const lib = new PlaybookLibrary(personas());
    const s = await lib.save("p", "pin", `export const meta = { name: "pin" };`);
    const f = path.join(os.tmpdir(), "x");
    void f;
    const v = path.join(process.env.PH_HOME!, "playbooks", "versions", `${s.hash}.ts`);
    await fs.writeFile(v, `export const meta = { name: "pin" };\nawait run\`evil\`;`);
    await expect(lib.version(s.hash)).rejects.toThrow(/doesn't match its hash/);
  });
});

describe("runs", () => {
  it("start by hand with inputs checked against meta.inputs, and end on disk", async () => {
    const { lib, m, reports } = await setup();
    await lib.save("p", "greet", `export const meta = { name: "greet", inputs: { who: "string", times: "number = 2" } };\nfor (let i = 0; i < inputs.times; i++) await run\`echo \${inputs.who}\`;\nreturn "greeted";`);
    await expect(m.start("p", "greet", {}, { kind: "hand", label: "you" })).rejects.toThrow(/who is required/);
    await expect(m.start("p", "greet", { who: 3 }, { kind: "hand", label: "you" })).rejects.toThrow(RunRefused);
    const r = await m.start("p", "greet", { who: "Ada Lovelace" }, { kind: "hand", label: "you", sessionId: "conv" });
    expect(r.key).toBe("Ada Lovelace");
    const end = await ended(m, r.id);
    expect(end).toMatchObject({ status: "done", result: "greeted" });
    expect(reports).toEqual(["Playbook greet finished"]);
    const d = await m.detail(r.id);
    expect(d.iterations[0]!.steps.map((s) => s.label)).toEqual(["echo 'Ada Lovelace'", "echo 'Ada Lovelace'"]);
    // A fresh manager finds it on disk.
    const again = new RunManager(lib, fakeHosts(async () => ({ code: 0, stdout: "", stderr: "" })).hosts);
    await again.load();
    expect(again.list({ all: true }).find((x) => x.id === r.id)?.status).toBe("done");
  });

  it("queue, skip or cancel by concurrency key", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { lib, m } = await setup(async (r) => {
      if (r.line === "deploy slow") await gate;
      return { code: 0, stdout: "", stderr: "" };
    });
    const pb = (name: string, ifRunning: string) => `export const meta = { name: "${name}", inputs: { what: "string" }, concurrency: { key: "deploy-\${inputs.cluster}", ifRunning: "${ifRunning}" } };\nawait run\`deploy \${inputs.what}\`;`;
    await lib.save("p", "dq", pb("dq", "queue"));
    await lib.save("p", "ds", pb("ds", "skip"));
    await lib.save("p", "dc", pb("dc", "cancel"));
    const a = await m.start("p", "dq", { what: "slow" }, { kind: "hand", label: "you" });
    const b = await m.start("p", "dq", { what: "fast" }, { kind: "hand", label: "you" });
    expect(m.get(b.id)!.summary.status).toBe("queued");
    await expect(m.start("p", "ds", { what: "x" }, { kind: "hand", label: "you" })).rejects.toThrow(/Skipped/);
    release();
    expect((await ended(m, a.id)).status).toBe("done");
    expect((await ended(m, b.id)).status).toBe("done");
    // cancel: the older run stops.
    let hold!: () => void;
    const held = new Promise<void>((r) => (hold = r));
    const h2 = await setup(async () => {
      await held;
      return { code: 0, stdout: "", stderr: "" };
    });
    await h2.lib.save("p", "dc", pb("dc", "cancel"));
    const old = await h2.m.start("p", "dc", { what: "1" }, { kind: "hand", label: "you" });
    await new Promise((r) => setTimeout(r, 30));
    const neu = await h2.m.start("p", "dc", { what: "2" }, { kind: "hand", label: "you" });
    expect((await ended(h2.m, old.id)).status).toBe("stopped");
    hold();
    expect((await ended(h2.m, neu.id)).status).toBe("done");
  });

  it("show their steps in the plan list of the conversation that started them", async () => {
    let go!: () => void;
    const wait = new Promise<void>((r) => (go = r));
    const { lib, m, plans } = await setup(async (r) => {
      if (r.line === "three") await wait;
      return { code: 0, stdout: "", stderr: "" };
    });
    await lib.save("p", "steps", `export const meta = { name: "steps" };\nawait run\`one\`; await run\`two\`; await run\`three\`;`);
    const r = await m.start("p", "steps", {}, { kind: "hand", label: "you", sessionId: "conv" });
    // Wait for the third step to start (a fixed delay was too short under a loaded test run).
    await vi.waitFor(() =>
      expect(plans.get("conv")).toMatchObject({ source: "playbook", title: "steps", steps: [{ text: "one", status: "done" }, { text: "two", status: "done" }, { text: "three", status: "in_progress" }] }),
    );
    go();
    await ended(m, r.id);
    expect(plans.get("conv")).toBeUndefined();
  });

  it("take a schedule's prompt as a playbook of one step, and say nothing when it has nothing to tell", async () => {
    const { m, notes, agents } = await setup();
    const r = await m.startPrompt("p", "schedule morning", "Check the dashboards", "schedule");
    expect(await ended(m, r.id)).toMatchObject({ status: "done", playbook: "schedule morning", version: 0, result: "All green", statusDetail: "All green" });
    expect(agents[0]).toMatchObject({ prompt: expect.stringMatching(/^Check the dashboards/), unattended: true, tools: ["*"], maxTurns: 200, keep: expect.any(String) });
    const q = await m.startPrompt("p", "watcher mrs · 1 new", "quiet", "watcher");
    await ended(m, q.id);
    expect(notes).toEqual(["All green"]);
  });

  it("count Copilot's credits, stop at limits.credits, and say when a dollar limit can't count", async () => {
    let m!: RunManager;
    let run = "";
    const s = await setup(async (r) => (m.recordUsage(m.get(run)!.summary.sessionId, null, "2026-12-03T10:00:00Z", 6), { code: 0, stdout: r.line, stderr: "" }));
    m = s.m;
    const body = "for (let i = 0; i < 4; i++) await run`x`;";
    await s.lib.save("p", "cr", `export const meta = { name: "cr", limits: { credits: 10 } };\n${body}`);
    run = (await m.start("p", "cr", {}, { kind: "hand", label: "you" })).id;
    const end = await ended(m, run);
    expect(end.statusDetail).toMatch(/10 credits are used/);
    expect(m.list({ all: true }).find((x) => x.id === run)?.creditsTotal).toBe(12);
    await s.lib.save("p", "usd", `export const meta = { name: "usd", limits: { usd: 1 } };\n${body}`);
    run = (await m.start("p", "usd", {}, { kind: "hand", label: "you" })).id;
    expect((await ended(m, run)).status).toBe("done");
    expect(s.notes.filter((n) => /limits\.credits/.test(n))).toHaveLength(1);
  });

  it("go on counting what a goal spent when it is started again for the same thing", async () => {
    let m!: RunManager;
    let run = "";
    const s = await setup(async (r) => (m.recordUsage(m.get(run)!.summary.sessionId, 0.5, new Date().toISOString(), 4), { code: 0, stdout: r.line, stderr: "" }));
    m = s.m;
    await s.lib.save("p", "g", `export const meta = { name: "g", inputs: { t: "string" }, goal: { from: "t" } };\nawait run\`x\`;`);
    const start = async (t: string) => {
      run = (await m.start("p", "g", { t }, { kind: "hand", label: "you" })).id;
      await ended(m, run);
      return m.list({ all: true }).find((x) => x.id === run)!;
    };
    expect(await start("T-1")).toMatchObject({ creditsTotal: 4, usdTotal: 0.5 });
    expect(await start("T-1")).toMatchObject({ creditsTotal: 8, usdTotal: 1, usdWeek: 1 }); // started again
    expect(await start("T-2")).toMatchObject({ creditsTotal: 4, usdTotal: 0.5 }); // another goal
  });

  it("run another playbook as a step, one level deep", async () => {
    const { lib, m } = await setup();
    await lib.save("p", "child", `export const meta = { name: "child", inputs: { n: "number" } };\nreturn inputs.n * 2;`);
    await lib.save("p", "parent", `export const meta = { name: "parent" };\nconst r = await playbook("child", { n: 21 }); return r.value;`);
    await lib.save("p", "deep", `export const meta = { name: "deep" };\nreturn (await playbook("parent", {})).value;`);
    const r = await m.start("p", "parent", {}, { kind: "hand", label: "you" });
    expect((await ended(m, r.id)).result).toBe(42);
    const d = await m.start("p", "deep", {}, { kind: "hand", label: "you" });
    expect((await ended(m, d.id)).statusDetail).toMatch(/one level deep/);
  });

  it("show what the playbook they run is doing and asking, and pass it comments, pause and resume", async () => {
    const { lib, m } = await setup();
    await lib.save("p", "helper", `export const meta = { name: "helper" };\nconst a = await ask("Ship it?", { options: ["Yes", "No"] });\nlet said;\nwhile (!(said = await comments()).length) await sleep("4h");\nreturn [a, said[0].text];`);
    await lib.save("p", "lead", `export const meta = { name: "lead" };\nreturn (await playbook("helper", {})).value;`);
    const r = await m.start("p", "lead", {}, { kind: "hand", label: "you" });
    const parent = () => m.get(r.id)!.summary;
    await vi.waitFor(() => expect(parent().need?.what).toBe("Ship it?"));
    expect(parent().status).toBe("waiting");
    expect(parent().statusDetail).toBe("helper: Ship it?");
    const step = m.get(r.id)!.detail().iterations.flatMap((i) => i.steps).find((s) => s.kind === "playbook")!;
    const kid = m.get(step.runId!)!;
    expect(kid.summary.playbook).toBe("helper");
    m.reply(r.id, parent().need!.id, { option: "Yes" });
    await vi.waitFor(() => expect(kid.summary.status).toBe("sleeping"));
    expect(parent().need).toBeUndefined();
    expect(parent().status).toBe("running");
    expect(parent().statusDetail).toBe("helper: sleeping");
    m.control(r.id, "pause");
    expect(kid.summary.status).toBe("paused");
    m.control(r.id, "resume");
    expect(kid.summary.status).toBe("sleeping");
    await m.comment(r.id, "go ahead");
    expect((await ended(m, r.id)).result).toEqual([{ option: "Yes" }, "go ahead"]);
    const steps = (await m.detail(r.id)).iterations.flatMap((i) => i.steps);
    expect(steps.some((s) => s.kind === "comment" && s.label === "You: go ahead · passed to helper")).toBe(true);
  });
});

describe("durable runs", () => {
  it("survive a restart in a sleep, wake once when overdue, and keep their state", async () => {
    const ran: string[] = [];
    const cmds = async (r: CommandRequest) => (ran.push(r.line), { code: 0, stdout: "", stderr: "" });
    const lib = new PlaybookLibrary(personas());
    await lib.save("p", "loop", `export const meta = { name: "loop", state: { n: "number = 0" } };\nfor (;;) { await run\`tick \${state.n}\`; state.n++; await checkpoint(); if (state.n === 3) return state.n; await sleep(400); }`);
    const a = new RunManager(lib, fakeHosts(cmds).hosts);
    const r = await a.start("p", "loop", {}, { kind: "hand", label: "you" });
    for (let i = 0; i < 100 && a.get(r.id)?.summary.status !== "sleeping"; i++) await new Promise((res) => setTimeout(res, 10));
    a.detachAll(); // Swan stops while it sleeps
    await new Promise((res) => setTimeout(res, 600)); // and stays stopped past the wake-up
    const b = new RunManager(lib, fakeHosts(cmds).hosts);
    await b.load();
    const end = await b.waitFor(r.id);
    expect(end).toMatchObject({ status: "done", result: 3, iterations: 3 });
    expect(ran).toEqual(["tick 0", "tick 1", "tick 2"]);
  });

  it("wait for the run they started after a restart, instead of starting it again", async () => {
    let hang = true;
    const ran: string[] = [];
    const cmds = async (r: CommandRequest) => (ran.push(r.line), hang && r.line === "work" ? new Promise<never>(() => {}) : { code: 0, stdout: "", stderr: "" });
    const lib = new PlaybookLibrary(personas());
    await lib.save("p", "kid", `export const meta = { name: "kid", inputs: { t: "string" }, goal: { from: "t" } };\nawait agent({ prompt: "x", output: { ok: "boolean" }, check: { work: () => run\`work\` } }); return "made";`);
    await lib.save("p", "mum", `export const meta = { name: "mum", state: { n: "number = 0" } };\nif (!state.n) { state.n = 1; await checkpoint(); }\nreturn (await playbook("kid", { t: "a" })).value;`);
    const a = new RunManager(lib, fakeHosts(cmds).hosts);
    const r = await a.start("p", "mum", {}, { kind: "hand", label: "you" });
    await vi.waitFor(() => expect(ran).toEqual(["work"]));
    a.detachAll();
    hang = false;
    const b = new RunManager(lib, fakeHosts(cmds).hosts);
    await b.load();
    expect(await b.waitFor(r.id)).toMatchObject({ status: "done", result: "made" });
    expect(b.list({ all: true }).filter((x) => x.playbook === "kid")).toHaveLength(1);
    expect(ran).toEqual(["work", "work"]);
  });

  it("are removed with their session 60 days after they ended, unless their checkout was kept", async () => {
    const { lib, m } = await setup();
    await lib.save("p", "old", `export const meta = { name: "old", inputs: { t: "string" }, goal: { from: "t" } };`);
    const r = await m.start("p", "old", { t: "x" }, { kind: "hand", label: "you" });
    const end = await ended(m, r.id);
    const again = async (patch: Partial<RunSummary>) => {
      await lib.store.files(r.id).saveSummary({ ...end, ...patch });
      const h = fakeHosts(async () => ({ code: 0, stdout: "", stderr: "" }));
      const b = new RunManager(lib, h.hosts);
      await b.load();
      return { there: b.list({ all: true }).some((x) => x.id === r.id), forgotten: h.forgotten.includes(r.sessionId) };
    };
    const days = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
    expect(await again({ endedAt: days(59) })).toEqual({ there: true, forgotten: false });
    expect(await again({ endedAt: days(70), goal: { ...end.goal!, checkout: { path: "/r", branch: "x", kept: true } } })).toEqual({ there: true, forgotten: false });
    expect(await again({ endedAt: days(70) })).toEqual({ there: false, forgotten: true });
    expect(await lib.store.list().then((l) => l.some((x) => x.id === r.id))).toBe(false);
  });

  it("aren't started a second time when they began before the others were loaded", async () => {
    const { m, agents } = await setup();
    const r = await m.startPrompt("p", "schedule late", "Post the standup", "schedule");
    await m.load();
    await ended(m, r.id);
    await new Promise((res) => setTimeout(res, 30));
    expect(agents).toHaveLength(1);
  });

  it("take your edit of the state at once", async () => {
    const ran: string[] = [];
    const { lib, m } = await setup(async (r) => (ran.push(r.line), { code: 0, stdout: "", stderr: "" }));
    await lib.save("p", "seen", `export const meta = { name: "seen", state: { suggested: "string[] = ['a']" } };\nfor (;;) { await run\`have \${state.suggested.length}\`; await checkpoint(); await sleep("1h"); }`);
    const r = await m.start("p", "seen", {}, { kind: "hand", label: "you" });
    for (let i = 0; i < 100 && m.get(r.id)?.summary.status !== "sleeping"; i++) await new Promise((res) => setTimeout(res, 10));
    await expect(m.editState(r.id, { suggested: ["a"], extra: 1 })).rejects.toThrow(/state/);
    const d = await m.editState(r.id, { suggested: [] });
    expect(d.state).toEqual({ suggested: [] });
    expect(d.stateEdits).toHaveLength(1);
    m.control(r.id, "wake");
    for (let i = 0; i < 100 && ran.length < 2; i++) await new Promise((res) => setTimeout(res, 10));
    expect(ran).toEqual(["have 1", "have 0"]);
    m.control(r.id, "stop");
  });
});
