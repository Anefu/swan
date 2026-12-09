// Tools and outputs a context carries: MCP tools found and called by name, and outputs the agent drops.
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { ChatItem } from "@ph/shared";
import { MemoryStore } from "../memory.js";
import { DROP_OUTPUTS } from "./drop-outputs.js";
import { MCP_CALL, mcpCallTool, mcpSearchTool } from "./mcp-search.js";
import { ProviderError, systemText, type ContentBlockParam, type MessageParam, type SystemPrompt } from "./providers.js";
import { SessionManager, type SessionDeps } from "./session.js";
import { mcpTool, type ToolDef } from "./tools.js";

let personas = 0;

/** A session over a fake model. `answer` decides each conversation request; checkpoint requests always succeed. */
function setup(answer: (messages: MessageParam[]) => { error?: string; tokens?: number } = () => ({}), budget?: number) {
  const pid = `po${++personas}`;
  const persona = {
    id: pid,
    folders: [],
    errors: [],
    config: {
      name: "P",
      instructions: "",
      skills: [],
      model: undefined,
      connections: {},
      network: { allow: [] },
      memory: { autoBrief: false, briefTokens: 0, autoDream: false },
      permissions: { default: "allow", allow: [], ask: [], deny: ["mcp__gl__delete_mr"] },
      mcpServers: {},
    },
  };
  const requests: MessageParam[][] = [];
  const notices: string[] = [];
  const deps = {
    personas: { get: (id: string) => (id === pid ? persona : undefined), namedRefs: () => [] },
    skills: { get: () => undefined },
    settings: { defaultModel: { provider: "fake", id: "m" }, providers: { fake: { type: "anthropic" }, cheap: { type: "anthropic" } }, rolloverStrategy: "full", contextLimitTokens: 200_000, rolloverAt: 0.75 },
    memory: new MemoryStore(),
    usage: { record: vi.fn(), setContext: vi.fn() },
    proxy: { register: vi.fn(), unregister: vi.fn() },
    connections: Object.assign(new EventEmitter(), { usable: () => undefined }),
    broadcast: vi.fn((ev: { type: string; item?: ChatItem }) => {
      if (ev.item?.kind === "notice") notices.push(ev.item.text);
    }),
    onApprovalsChanged: vi.fn(),
    providers: {
      releaseSession: vi.fn(),
      contextBudget: vi.fn(async () => budget),
      runTurn: vi.fn(async (_provider: string, r: { system: SystemPrompt; messages: MessageParam[] }) => {
        const usage = (inputTokens: number) => ({ inputTokens, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 });
        if (systemText(r.system).includes("You write checkpoints")) {
          return { content: [{ type: "text", text: JSON.stringify({ objective: "the goal", nextAction: "go on", sources: [] }) }], toolUses: [], stopReason: "end_turn", usage: usage(1) };
        }
        requests.push(structuredClone(r.messages));
        const a = answer(r.messages);
        if (a.error) throw new ProviderError(a.error);
        return { content: [{ type: "text", text: "ok" }], toolUses: [], stopReason: "end_turn", usage: usage(a.tokens ?? 1_000) };
      }),
    },
    runtime: { stopSession: vi.fn(async () => {}) },
    diffs: { removeSession: vi.fn(async () => {}) },
    attachments: { removeSession: vi.fn(async () => {}) },
  } as unknown as SessionDeps;
  const m = new SessionManager(deps);
  const s = m.create(pid, "A");
  return {
    s,
    x: s as unknown as Internals,
    deps,
    requests,
    notices,
    done: async () => {
      for (const c of m.list(pid)) await m.remove(c.id);
    },
  };
}

type Internals = {
  openEpoch(): Promise<void>;
  pushUser(c: string | ContentBlockParam[]): void;
  agentTurns(message: string | ContentBlockParam[]): Promise<void>;
  rolloverReason(incoming?: number): string | null;
  prepareEpoch(incoming?: number): Promise<void>;
  contextLimit(): number;
  addItem(it: ChatItem): void;
  epoch: { n: number; messages: MessageParam[]; contextTokens?: number; measuredAt?: number };
  liveTools: Map<string, ToolDef>;
  mcpTools: Map<string, ToolDef>;
  items: ChatItem[];
  policy(): unknown;
  dropMarked(): void;
  auxCall(system: string, prompt: string, purpose: string): Promise<{ text: string }>;
  runOne(tu: { id: string; name: string; input: Record<string, unknown> }, policy: unknown, signal: AbortSignal, unattended: boolean): Promise<ContentBlockParam>;
};


const gl = (name: string, call = vi.fn(async (a: Record<string, unknown>) => ({ text: `${name} ${JSON.stringify(a)}` }))) =>
  mcpTool({ server: "gl", tool: name, qualifiedName: `mcp__gl__${name}`, description: `GitLab ${name.replace("_", " ")}`, inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] }, call });

function withMcp() {
  const t = setup();
  const tools = [gl("get_mr"), gl("delete_mr")];
  t.x.mcpTools = new Map(tools.map((d) => [d.name, d]));
  t.x.liveTools = new Map([mcpSearchTool(() => tools), mcpCallTool()].map((d) => [d.name, d]));
  const call = (input: Record<string, unknown>, id = "tu_1") => t.x.runOne({ id, name: MCP_CALL, input }, t.x.policy(), new AbortController().signal, false);
  return { ...t, call };
}

const text = (b: ContentBlockParam) => (b.type === "tool_result" ? (typeof b.content === "string" ? b.content : JSON.stringify(b.content)) : "");

describe("mcp_call", () => {
  it("runs the tool it names, shown as that tool", async () => {
    const { x, call, done } = withMcp();
    const r = await call({ tool: "mcp__gl__get_mr", arguments: { id: 3 } });
    expect(text(r)).toBe('get_mr {"id":3}');
    expect(r).toMatchObject({ tool_use_id: "tu_1" });
    expect(x.items.find((i) => i.id === "tu_1")).toMatchObject({ kind: "tool_call", name: "mcp__gl__get_mr", status: "done" });
    await done();
  });

  it("is checked against the rules of the tool it names", async () => {
    const { x, call, done } = withMcp();
    const r = await call({ tool: "mcp__gl__delete_mr", arguments: { id: 3 } });
    expect(text(r)).toMatch(/Denied by the persona's permission policy/);
    expect(x.items.find((i) => i.id === "tu_1")).toMatchObject({ name: "mcp__gl__delete_mr", status: "denied" });
    await done();
  });

  it("refuses arguments that don't match the tool's schema, and tools it doesn't have", async () => {
    const { call, done } = withMcp();
    expect(text(await call({ tool: "mcp__gl__get_mr", arguments: { id: "three" } }, "a"))).toMatch(/Invalid input/);
    expect(text(await call({ tool: "mcp__gl__close_mr", arguments: {} }, "b"))).toMatch(/mcp_search/);
    await done();
  });
});

describe("dropped outputs", () => {
  it("carry their id when large, so the agent can name them", async () => {
    const { x, done } = setup();
    const big = { ...gl("get_mr", vi.fn(async () => ({ text: "y".repeat(3_000) }))) };
    x.liveTools = new Map([[big.name, big]]);
    const r = await x.runOne({ id: "tu_big", name: big.name, input: { id: 1 } }, x.policy(), new AbortController().signal, false);
    expect(text(r).startsWith("[output id: tu_big]\n")).toBe(true);
    await done();
  });

  it("leave the context when the context would roll over, and the size is estimated again", async () => {
    const { x, done } = setup();
    await x.openEpoch();
    x.epoch.messages.push(
      { role: "user", content: "read it" },
      { role: "assistant", content: [{ type: "tool_use", id: "r1", name: "read_file", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", content: "z".repeat(500_000) }] },
      { role: "assistant", content: [{ type: "tool_use", id: "d1", name: DROP_OUTPUTS, input: { ids: ["r1"], keep: "the error is on line 40" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "d1", content: "Marked 1 output." }] },
    );
    x.epoch.contextTokens = 150_000;
    x.epoch.measuredAt = 3;
    x.dropMarked();
    const r = (x.epoch.messages[2]!.content as ContentBlockParam[])[0]!;
    expect(text(r)).toMatch(/^\[Output dropped by the agent \(500000 characters\)\. What mattered: the error is on line 40/);
    expect(x.epoch.contextTokens).toBeUndefined();
    expect(x.rolloverReason()).toBeNull();
    await done();
  });
});

describe("the memory model", () => {
  it("runs /dream, while checkpoints stay on the conversation's model", async () => {
    const { x, deps, done } = setup();
    const p = (deps.personas as unknown as { get(id: string): { config: { memory: Record<string, unknown> } } }).get((x as unknown as { personaId: string }).personaId);
    p.config.memory.model = { provider: "cheap", id: "small" };
    await x.auxCall("s", "tidy", "dream");
    await x.auxCall("You write checkpoints", "go", "checkpoint");
    const calls = (deps.providers.runTurn as unknown as { mock: { calls: [string, { model: string }][] } }).mock.calls;
    expect(calls.map(([prov, r]) => `${prov}/${r.model}`)).toEqual(["cheap/small", "fake/m"]);
    await done();
  });
});
