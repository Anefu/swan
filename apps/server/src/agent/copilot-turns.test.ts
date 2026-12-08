// The Copilot adapter's own turns, on a scripted SDK client: which messages go on in the live session and
// which make it start a new one with the history as text.
import { describe, expect, it, vi } from "vitest";

type Handler = (ev: unknown) => void;
const sessions: FakeSession[] = [];
let log: string[] = [];
let answerOnly = false; // each model step ends the turn with text instead of asking for a tool

class FakeSession {
  handlers = new Set<Handler>();
  pending: { toolCallId: string; requestId: string; toolName: string; arguments: unknown }[] = [];
  sent: { prompt: string; mode?: string }[] = [];
  answers: string[] = [];
  id = sessions.push(this);
  sessionId = `sdk_${this.id}`;
  connection = {};
  turns = 0;
  rpc = {
    tools: {
      listPendingRequests: async () => ({ items: this.pending }),
      handlePendingToolCall: async (r: { requestId: string; result: { textResultForLlm: string } }) => {
        log.push(`answer ${this.id}`);
        this.answers.push(r.result.textResultForLlm);
        this.pending = this.pending.filter((p) => p.requestId !== r.requestId);
        if (!this.pending.length) this.next();
        return { success: true };
      },
    },
  };
  on(h: Handler) {
    this.handlers.add(h);
    return () => this.handlers.delete(h);
  }
  emit(type: string, data: unknown = {}) {
    for (const h of [...this.handlers]) h({ type, data });
  }
  expired = false;
  async send(m: { prompt: string; mode?: string }) {
    if (this.expired) throw new Error(`Request session.send failed with message: Session not found for sessionId: ${this.sessionId}`);
    log.push(`send ${this.id}${m.mode ? ` ${m.mode}` : ""}`);
    this.sent.push(m);
    if (m.mode !== "immediate") this.next();
  }
  /** Each model step asks for one tool. */
  next() {
    if (answerOnly)
      return void setTimeout(() => {
        this.emit("assistant.message", { messageId: `m_${this.id}_${++this.turns}`, content: "done" });
        this.emit("session.idle");
      }, 1);
    setTimeout(() => {
      const id = `call_${this.id}_${++this.turns}`;
      this.pending = [{ toolCallId: id, requestId: `r_${id}`, toolName: "look", arguments: {} }];
      this.emit("external_tool.requested", { toolCallId: id, requestId: `r_${id}`, toolName: "look", arguments: {} });
    }, 1);
  }
  async abort() {}
  async disconnect() {}
}

vi.mock("./copilot-sdk.js", () => ({
  loadCopilotSdk: async () => ({
    CopilotClient: class {
      connection = {};
      state = "connected";
      getState = () => "connected";
      start = async () => {};
      stop = async () => {};
      listSessions = async () => [];
      deleteSession = async () => {};
      rpc = { models: { list: async () => ({ models: [{ id: "m" }] }) } };
      createSession = async () => new FakeSession();
    },
  }),
}));

const { CopilotProvider } = await import("./copilot.js");
type Msg = Parameters<InstanceType<typeof CopilotProvider>["runTurn"]>[0]["messages"][number];
const cb = { onBlockStart: () => {}, onDelta: () => {}, onBlockStop: () => {} };

async function start() {
  log = [];
  answerOnly = false;
  sessions.length = 0;
  const p = new CopilotProvider("copilot", { type: "copilot" } as never, () => "github_pat_x");
  const messages: Msg[] = [{ role: "user", content: "go" }];
  const turn = async () => {
    const r = await p.runTurn({ model: "m", system: "s", tools: [], messages, maxTokens: 100, signal: new AbortController().signal, sessionId: "a" }, cb);
    messages.push({ role: "assistant", content: r.content });
    return r;
  };
  const result = (id: string, text: string) => ({ type: "tool_result" as const, tool_use_id: id, content: text });
  return { p, messages, turn, result };
}

describe("a Copilot turn", () => {
  it("goes on in the live session when something was said with the tool results", async () => {
    const { p, messages, turn, result } = await start();
    const one = await turn();
    messages.push({ role: "user", content: [result(one.toolUses[0]!.id, "x".repeat(20_000)), { type: "text", text: "Use UTC" }] });
    await turn();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.sent.map((m) => [m.prompt, m.mode])).toEqual([["go", undefined], ["Use UTC", "immediate"]]);
    expect(log).toEqual(["send 1", "send 1 immediate", "answer 1"]); // before the answer that sets it going
    expect(sessions[0]!.answers[0]).toHaveLength(20_000);
    await p.shutdown();
  });

  it("keeps the end of long results, and what is new after the replay, when the session had to start again", async () => {
    const { p, messages, turn, result } = await start();
    const one = await turn();
    await p.release("a");
    messages.push({ role: "user", content: [result(one.toolUses[0]!.id, `${"x".repeat(20_000)}THE END`), { type: "text", text: "Use UTC" }] });
    await turn();
    expect(sessions).toHaveLength(2);
    const prompt = sessions[1]!.sent[0]!.prompt;
    const [, after] = prompt.split(/<\/harness-replay-[^>]*>\n\n/);
    expect(prompt).toContain("THE END");
    expect(after).toMatch(/with this new message:\nUse UTC$/);
    await p.shutdown();
  });

  it("starts the session again when the runtime dropped it while idle", async () => {
    const { p, messages, turn } = await start();
    answerOnly = true;
    await turn();
    sessions[0]!.expired = true; // left idle past the runtime's timeout
    messages.push({ role: "user", content: "and now?" });
    const r = await turn();
    expect(r.content).toEqual([{ type: "text", text: "done" }]);
    expect(sessions).toHaveLength(2);
    const prompt = sessions[1]!.sent[0]!.prompt;
    expect(prompt).toContain("go");
    expect(prompt).toMatch(/New message from the user:\nand now\?$/);
    await p.shutdown();
  });
});
