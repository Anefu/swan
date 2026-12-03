// What an agent step of a playbook carries: its memory brief, a full context condensed on the way, a
// named agent's earlier steps, and what the user said ending up in the persona's memory.
import { EventEmitter } from "node:events";
import { nowIso } from "../util.js";
import { describe, expect, it, vi } from "vitest";
import { MemoryStore } from "../memory.js";
import { SessionManager, STEP_RESULT, type Session, type SessionDeps, type StepContext } from "./session.js";
import { ProviderError, systemText, type MessageParam, type SystemPrompt } from "./providers.js";
import { zodTool, type ToolDef } from "./tools.js";
import { z } from "zod";

type Req = { system: SystemPrompt; messages: MessageParam[]; tools: ToolDef[] };
type Reply = { tool?: string; input?: unknown; text?: string; tokens?: number; error?: string | Error };
let personas = 0;

function setup(o: { autoDream?: boolean; limit?: number } = {}) {
  const pid = `step${++personas}`;
  const persona = { id: pid, folders: [], errors: [], config: { name: "P", instructions: "", skills: [], connections: {}, network: { allow: [] }, sandbox: {}, memory: { autoBrief: true, briefTokens: 1500, autoDream: o.autoDream ?? false }, permissions: { default: "allow", allow: [], ask: [], deny: [] }, unattended: { allow: [], credentials: {} } } };
  const reqs: Req[] = [];
  const aux: { system: string; prompt: string }[] = [];
  let script: (n: number, r: Req) => Reply = () => ({ text: "?" });
  let auxReply: (system: string, prompt: string) => string = () => JSON.stringify({ objective: "Build it", nextAction: "write the last file", decisions: ["keep the old field"], sources: [] });
  const deps = {
    personas: { get: (id: string) => (id === pid ? persona : undefined), namedRefs: () => [] },
    skills: { get: () => undefined },
    settings: { defaultModel: { provider: "fake", id: "m" }, providers: { fake: { type: "openai" } }, rolloverStrategy: "full", contextLimitTokens: o.limit ?? 100_000, rolloverAt: 0.75, toolOutputLimit: 30_000 },
    memory: new MemoryStore(),
    usage: { record: vi.fn(), setContext: vi.fn() },
    proxy: { register: vi.fn(), unregister: vi.fn() },
    connections: Object.assign(new EventEmitter(), { usable: () => undefined }),
    broadcast: vi.fn(),
    onApprovalsChanged: vi.fn(),
    providers: {
      releaseSession: vi.fn(),
      runTurn: vi.fn(async (_p: string, r: Req) => {
        const system = systemText(r.system);
        if (!r.tools.length) {
          aux.push({ system, prompt: String(r.messages[0]!.content) });
          return { content: [{ type: "text", text: auxReply(system, String(r.messages[0]!.content)) }], toolUses: [], stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } };
        }
        reqs.push({ system: r.system, tools: r.tools, messages: structuredClone(r.messages) });
        const a = script(reqs.length, r);
        if (a.error) throw typeof a.error === "string" ? new Error(a.error) : a.error;
        const use = a.tool ? [{ type: "tool_use" as const, id: `tu_${reqs.length}_${Math.random()}`, name: a.tool, input: a.input ?? {} }] : [];
        return { content: [...(a.text ? [{ type: "text", text: a.text }] : []), ...use], toolUses: use, stopReason: use.length ? "tool_use" : "end_turn", usage: { inputTokens: a.tokens ?? 100, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } };
      }),
    },
    runtime: { stopSession: vi.fn(async () => {}) },
    diffs: { removeSession: vi.fn(async () => {}) },
    attachments: { removeSession: vi.fn(async () => {}) },
  } as unknown as SessionDeps;
  const m = new SessionManager(deps);
  const s = m.create(pid, "playbook t", "playbook t");
  s.markRun("run_1", "playbook t");
  const inner = s as unknown as { stepReady: () => Promise<void>; openEpoch: () => Promise<void>; epoch: unknown; liveTools: Map<string, ToolDef> };
  const look = zodTool({ name: "look", description: "Look", schema: z.object({}), preview: () => "look", run: async () => ({ text: "seen ".repeat(200) }) });
  inner.liveTools.set("look", look);
  inner.stepReady = async () => void (inner.epoch ?? (await inner.openEpoch()));
  const step = async (brief: string, extra: Partial<Parameters<Session["stepAgent"]>[0]> = {}) => {
    let value: unknown;
    const resultTool = zodTool({ name: STEP_RESULT, description: "Answer", schema: z.object({ ok: z.boolean() }), preview: () => "answer", run: async (i) => ((value = i), { text: "Recorded." }) });
    const out = await s.stepAgent({ label: "step", brief, resultTool, hasResult: () => value !== undefined, maxTurns: 30, unattended: false, signal: new AbortController().signal, overBudget: () => null, ...extra });
    return { out, value };
  };
  return { s, deps, pid, reqs, aux, step, script: (f: typeof script) => void (script = f), auxReply: (f: typeof auxReply) => void (auxReply = f), done: () => m.remove(s.id) };
}

const text = (r: Req) => JSON.stringify(r.messages);
const answer = { tool: STEP_RESULT, input: { ok: true } };

describe("an agent step's context", () => {
  it("is condensed when it fills up, and the work goes on to its answer", async () => {
    const t = setup();
    t.script((n) => (n < 4 ? { tool: "look", text: `working ${n}`, tokens: n === 3 ? 80_000 : 10_000 } : answer));
    const { out, value } = await t.step("The task: build it");
    expect(out).toMatchObject({ ok: true, turns: 4 });
    expect(value).toEqual({ ok: true });
    expect(t.aux).toHaveLength(1);
    expect(t.aux[0]!.prompt).toContain("working 2");
    const after = t.reqs[3]!;
    expect(after.messages).toHaveLength(1);
    for (const s of ["The task: build it", "Next action: write the last file", "keep the old field", "Most recent events", "working 3"]) expect(text(after), s).toContain(s);
    await t.done();
  });

  it("is condensed when the provider refuses it as too long, and gives up only when a fresh one is refused too", async () => {
    const t = setup();
    t.script((n) => (n === 2 ? { error: "prompt is too long: 205000 tokens > 200000 maximum" } : n === 1 ? { tool: "look" } : answer));
    expect((await t.step("task")).out.ok).toBe(true);
    const u = setup();
    u.script(() => ({ error: "prompt is too long: 205000 tokens > 200000 maximum" }));
    expect((await u.step("task")).out).toMatchObject({ ok: false });
    expect(u.aux).toHaveLength(0);
    await t.done();
    await u.done();
  });

  it("goes on from its most recent events when no summary could be written, and keeps what the user said meanwhile", async () => {
    const t = setup();
    let send!: (s: string) => boolean;
    t.auxReply(() => "sorry");
    t.script((n) => {
      if (n === 2) send("use UTC");
      return n === 1 ? { tool: "look", tokens: 10_000 } : n === 2 ? { tool: "look", text: "half way", tokens: 99_000 } : answer;
    });
    expect((await t.step("task", { reachable: (f) => (send = f) })).out.ok).toBe(true);
    expect(text(t.reqs[2]!)).toContain("half way");
    expect(text(t.reqs[2]!)).toContain("use UTC");
    await t.done();
  });

  it("starts with the memory brief as it is now; a kept context keeps its own", async () => {
    const t = setup();
    t.script(() => answer);
    let kept: StepContext | null = null;
    await t.step("one", { keep: async (c) => void (kept = structuredClone(c)) });
    expect(systemText(t.reqs[0]!.system)).not.toContain("public API");
    await t.deps.memory.add(t.pid, { content: "Never change the public API", type: "preference", origin: "user", sources: [], by: "agent" });
    await t.step("two");
    expect(systemText(t.reqs[1]!.system)).toContain("Never change the public API");
    await t.step("three", { resume: { context: kept, message: "Next: three", next: true } });
    expect(systemText(t.reqs[2]!.system)).toBe(systemText(t.reqs[0]!.system));
    expect(text(t.reqs[2]!)).toContain("one");
    expect(text(t.reqs[2]!)).toContain("Next: three");
    await t.done();
  });

  it("has only the tools a step can use, and a prompt without the conversation's ways", async () => {
    const t = setup();
    const inner = t.s as unknown as { liveTools: Map<string, ToolDef> };
    for (const name of ["agent", "conversations", "plan", "ask_user", "schedule", "watch", "show_diff", "run_playbook", "bash"]) inner.liveTools.set(name, { ...inner.liveTools.get("look")!, name });
    t.script(() => answer);
    await t.step("one");
    expect(t.reqs[0]!.tools.map((d) => d.name)).toEqual(["look", "bash", "result"]);
    for (const w of ["sub-agent", "show_diff", "use plan", "Keep this conversation"]) expect(systemText(t.reqs[0]!.system), w).not.toContain(w);
    expect(systemText(t.reqs[0]!.system)).toContain("memory_update");
    await t.step("two", { tools: ["look", "schedule", "plan"] });
    expect(t.reqs[1]!.tools.map((d) => d.name)).toEqual(["look", "schedule", "result"]);
    await t.done();
  });

  it("doesn't count the time it waits for the user, and isn't lost to an error that only says it is the network", async () => {
    const t = setup();
    const inner = t.s as unknown as { approvals: Map<string, unknown>; unattendedSteps: number; liveTools: Map<string, ToolDef> };
    let during = 0;
    const slow = { ...inner.liveTools.get("look")!, name: "slow", run: async () => (during = inner.unattendedSteps, inner.approvals.set("x", {}), await new Promise((r) => setTimeout(r, 250)), inner.approvals.delete("x"), { text: "ok" }) };
    inner.liveTools.set("slow", slow);
    t.script((n) => (n === 1 ? { tool: "slow" } : answer));
    expect((await t.step("x", { timeMs: 150, unattended: true })).out.ok).toBe(true);
    expect([during, inner.unattendedSteps]).toEqual([1, 0]);
    let kept: StepContext | null = null;
    const u = setup();
    u.script((n) => (n < 3 ? { tool: "look", text: `found ${n}` } : { error: new ProviderError("Copilot could not list models: fetch failed") }));
    expect((await u.step("x", { keep: async (c) => void (kept = structuredClone(c)) })).out).toMatchObject({ ok: false, why: "temporary" });
    expect(JSON.stringify(kept)).toContain("found 2");
    await t.done();
    await u.done();
  });

  it("keeps the provider's session for another try, at most three, until the sandbox stops", async () => {
    const t = setup();
    t.script(() => answer);
    const released = () => (t.deps.providers.releaseSession as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]).split(":").slice(1).join(":"));
    await t.step("x", { sessionKey: "ctx_1" });
    await t.step("x", { sessionKey: "ctx_1" });
    expect(released()).toEqual([]);
    for (const n of [2, 3, 4]) await t.step("x", { sessionKey: `ctx_${n}` });
    expect(released()).toEqual(["ctx_1"]);
    await t.step("x");
    expect(released().at(-1)).toMatch(/^step:/);
    await t.s.stop();
    expect(released()).toEqual(expect.arrayContaining(["ctx_2", "ctx_3", "ctx_4"]));
    await t.done();
  });

  it("is kept when the provider fails, and nothing is tried at once", async () => {
    const t = setup();
    let kept: StepContext | null = null;
    t.script((n) => (n < 3 ? { tool: "look", text: `found ${n}` } : n === 3 ? { error: new ProviderError("Copilot: you have been rate limited", "temporary") } : answer));
    const { out } = await t.step("The task", { keep: async (c) => void (kept = structuredClone(c)) });
    expect(out).toMatchObject({ ok: false, why: "temporary", turns: 2, error: "Copilot: you have been rate limited" });
    expect(t.reqs).toHaveLength(3);
    expect((await t.step("The task", { resume: { context: kept, message: "go on" } })).out.ok).toBe(true);
    expect(text(t.reqs[3]!)).toContain("found 2");
    expect(text(t.reqs[3]!)).toContain("go on");
    const u = setup();
    u.script(() => ({ tool: "look" }));
    expect((await u.step("x", { maxTurns: 4 })).out).toMatchObject({ ok: false, why: "limit", error: "the step's 4 turns are used" });
    await t.done();
    await u.done();
  });

  it("a named agent's first step is an ordinary one", async () => {
    const t = setup();
    t.script(() => answer);
    await t.step("The whole brief", { resume: { context: null, message: "Next: x", next: true } });
    expect(t.reqs[0]!.messages).toEqual([{ role: "user", content: "The whole brief" }]);
    await t.done();
  });
});

describe("a conversation's sub-agent", () => {
  it("goes on from a summary when its context fills up", async () => {
    const t = setup();
    const inner = t.s as unknown as { stepReady: () => Promise<void>; startAgent: (i: object, ctx: object) => Promise<{ text: string; isError?: boolean }> };
    await inner.stepReady();
    Object.assign(t.deps, { catalog: { list: async () => [] } });
    Object.assign(t.deps.providers, { status: () => [{ name: "fake", ready: true }] });
    t.script((n) => (n < 3 ? { tool: "look", text: `read ${n}`, tokens: n === 2 ? 90_000 : 10_000 } : { text: "the report" }));
    const out = await inner.startAgent({ description: "look around", prompt: "Look at everything" }, { toolUseId: "tu_1", signal: new AbortController().signal });
    expect(out).toMatchObject({ text: "the report" });
    expect(t.reqs[2]!.messages).toHaveLength(1);
    for (const s of ["Look at everything", "Next action: write the last file", "read 2"]) expect(text(t.reqs[2]!), s).toContain(s);
    await t.done();
  });
});

describe("what the user says to a run", () => {
  const isDream = (a: { system: string }) => a.system.includes("long-term memory");

  it("is consolidated into memory as theirs, without the run's steps", async () => {
    const t = setup({ autoDream: true });
    t.script((n) => (n === 1 ? { tool: "look" } : answer));
    t.s.stepSaid({ text: "PROJ-7", start: true });
    await t.step("task");
    await t.s.stepEndDream();
    expect(t.aux.filter(isDream)).toHaveLength(0); // nothing said but the ticket
    t.s.stepSaid({ asked: "Approve the plan", detail: "Change the API", chose: "Send back", text: "Never change the public API" });
    t.auxReply((_s, p) => JSON.stringify({ add: [{ type: "preference", content: "Never change the public API", origin: "user", sources: [/\[(it_\w+)\] User: Never/.exec(p)![1]] }] }));
    await t.s.stepEndDream();
    const p = t.aux.find(isDream)!.prompt;
    for (const s of ["Asked the user: Approve the plan", "They chose: Send back", "User: Never change the public API", "User: PROJ-7"]) expect(p, s).toContain(s);
    expect(p).not.toContain("seen seen");
    expect((await t.deps.memory.list(t.pid)).map((r) => [r.content, r.origin, r.status])).toEqual([["Never change the public API", "user", "active"]]);
    await t.s.stepEndDream();
    expect(t.aux.filter(isDream)).toHaveLength(1); // once
    await t.done();
  });

  it("is consolidated a while after the last of it, and not when the persona turns that off", async () => {
    vi.useFakeTimers({ now: Date.parse(nowIso()) });
    try {
      const t = setup({ autoDream: true });
      const off = setup();
      t.s.stepSaid({ text: "Use UTC everywhere" });
      off.s.stepSaid({ text: "Use UTC everywhere" });
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      expect(t.aux).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(t.aux.filter(isDream)).toHaveLength(1));
      await off.s.stepEndDream();
      expect(off.aux).toHaveLength(0);
      await t.done();
      await off.done();
    } finally {
      vi.useRealTimers();
    }
  });
});
