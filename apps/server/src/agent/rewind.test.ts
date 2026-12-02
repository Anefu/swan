import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ChatItem } from "@ph/shared";
import { MemoryStore } from "../memory.js";
import { SnapshotStore } from "../snapshots.js";
import { planFromItems, planTool, planVisible } from "./plan-tool.js";
import type { MessageParam } from "./providers.js";
import { SessionManager, type Session, type SessionDeps } from "./session.js";
import { zodTool, type ToolDef } from "./tools.js";

type Step = { tool?: { name: string; input: Record<string, unknown> }; text?: string };

/**
 * A conversation over a scripted model, in a writable folder on this machine. Each user message's
 * script is a list of steps; tools write the folder directly, as the sandbox would through its mount.
 */
async function setup(scripts: Record<string, Step[]>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rewind-"));
  const work = path.join(dir, "work");
  await fs.mkdir(work);
  const pid = `pr${Math.random().toString(36).slice(2, 7)}`;
  const persona = {
    id: pid,
    folders: [{ hostPath: work, mountPath: "/workspace/work", mode: "rw" }],
    errors: [],
    config: {
      name: "P",
      instructions: "",
      skills: [],
      model: undefined,
      connections: {},
      network: { allow: [] },
      memory: { autoBrief: false, briefTokens: 0, autoDream: false },
      permissions: { default: "allow", allow: [], ask: [], deny: [] },
    },
  };
  const host = (p: string) => path.join(work, path.posix.relative("/workspace/work", path.posix.resolve("/workspace/work", p)));
  const tools: ToolDef[] = [
    zodTool({
      name: "write_file",
      description: "w",
      schema: z.object({ path: z.string(), content: z.string() }),
      preview: (i) => i.path,
      primaryArg: (i) => i.path,
      run: async (i) => (await fs.writeFile(host(i.path), i.content), { text: "ok" }),
    }),
    zodTool({
      name: "bash",
      description: "b",
      schema: z.object({ command: z.string() }),
      preview: (i) => i.command,
      primaryArg: (i) => i.command,
      run: async (i) => {
        // "rm x" or "echo t > x" in the folder.
        const [, op, a, b] = /^(rm|echo) (\S+)(?: > (\S+))?$/.exec(i.command) ?? [];
        if (op === "rm") await fs.rm(host(a!));
        if (op === "echo") await fs.writeFile(host(b!), a + "\n");
        return { text: "[exit code 0]" };
      },
    }),
  ];
  const snapshots = new SnapshotStore(() => path.join(dir, "snapshots"));
  const deps = {
    personas: { get: (id: string) => (id === pid ? persona : undefined), namedRefs: () => [] },
    skills: { get: () => undefined },
    settings: { defaultModel: { provider: "fake", id: "m" }, providers: {}, rolloverStrategy: "full", contextLimitTokens: 200_000, rolloverAt: 0.75, toolOutputLimit: 10_000 },
    memory: new MemoryStore(),
    usage: { record: vi.fn(), setContext: vi.fn() },
    proxy: { register: vi.fn(), unregister: vi.fn() },
    connections: Object.assign(new EventEmitter(), { usable: () => undefined }),
    broadcast: vi.fn(),
    onApprovalsChanged: vi.fn(),
    providers: {
      releaseSession: vi.fn(),
      contextBudget: vi.fn(async () => undefined),
      runTurn: vi.fn(async (_p: string, r: { messages: MessageParam[] }) => {
        // The script of the latest plain-text user message; the step is how many replies came after it.
        let at = r.messages.length - 1;
        while (at >= 0 && !(r.messages[at]!.role === "user" && typeof r.messages[at]!.content === "string")) at--;
        const script = scripts[r.messages[at]!.content as string] ?? [];
        const step = script[r.messages.slice(at).filter((m) => m.role === "assistant").length] ?? { text: "done" };
        const usage = { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
        if (step.tool) {
          const id = `tu_${Math.random().toString(36).slice(2, 8)}`;
          return { content: [{ type: "tool_use", id, name: step.tool.name, input: step.tool.input }], toolUses: [{ id, name: step.tool.name, input: step.tool.input }], stopReason: "tool_use", usage };
        }
        return { content: [{ type: "text", text: step.text }], toolUses: [], stopReason: "end_turn", usage };
      }),
    },
    runtime: { stopSession: vi.fn(async () => {}) },
    diffs: { removeSession: vi.fn(async () => {}), copySession: vi.fn(async () => {}) },
    attachments: { removeSession: vi.fn(async () => {}), copySession: vi.fn(async () => {}) },
    snapshots,
  } as unknown as SessionDeps;
  const m = new SessionManager(deps);
  const s = m.create(pid, "Pool size");
  const live = (x: Session) => {
    const i = x as unknown as Record<string, unknown>;
    i.liveTools = new Map([...tools, planTool({ set: (p) => (i.setPlan as (p: unknown) => void).call(x, p) })].map((t) => [t.name, t]));
    i.container = "c";
    i.ensureStarted = async () => {};
    i.restartIfDue = async () => {};
    i.workdir = "/workspace/work";
  };
  live(s);
  const send = async (x: Session, text: string) => {
    await x.sendMessage(text);
    for (let n = 0; (x as unknown as { loopRunning: boolean }).loopRunning && n < 200; n++) await new Promise((r) => setTimeout(r, 5));
  };
  const users = (x: Session) => x.items.filter((it): it is Extract<ChatItem, { kind: "user" }> => it.kind === "user");
  const epoch = (x: Session) => (x as unknown as { epochs: { messages: MessageParam[] }[] }).epochs.at(-1)!;
  return { m, s, work, snapshots, send, users, epoch, live, done: () => Promise.all(m.list(pid).map((c) => m.remove(c.id, true))) };
}

describe("rewind", () => {
  it("treats the agent's last edits as its own even when the end of the turn is slow", async () => {
    const { s, work, send, users, snapshots, done } = await setup({
      first: [{ tool: { name: "write_file", input: { path: "a.txt", content: "v1\n" } } }],
      second: [{ tool: { name: "write_file", input: { path: "a.txt", content: "v2\n" } } }],
    });
    // A slow disk: noting the files as the turn left them takes a while (it raced a rewind on CI).
    const endTurn = snapshots.endTurn.bind(snapshots);
    let turns = 0;
    snapshots.endTurn = async (id: string) => {
      if (++turns === 2) await new Promise((r) => setTimeout(r, 150)); // only the second turn's note is slow
      return endTurn(id);
    };
    await fs.writeFile(path.join(work, "a.txt"), "v0\n");
    await send(s, "first");
    await new Promise((r) => setTimeout(r, 50)); // the first turn's note is written
    await send(s, "second");
    expect(await fs.readFile(path.join(work, "a.txt"), "utf8")).toBe("v2\n");
    const second = users(s)[1]!;
    expect((await s.rewindInfo(second.id)).edited).toEqual([]);
    const r = await s.rewind(second.id, "files");
    expect(r.kept ?? []).toEqual([]);
    expect(await fs.readFile(path.join(work, "a.txt"), "utf8")).toBe("v1\n");
    await done();
  });

  it("runs a message sent while the end of the turn is still being noted", async () => {
    const { s, work, send, snapshots, done } = await setup({
      first: [],
      second: [{ tool: { name: "write_file", input: { path: "a.txt", content: "second ran\n" } } }],
    });
    const endTurn = snapshots.endTurn.bind(snapshots);
    let sent = false;
    snapshots.endTurn = async (id: string) => {
      if (!sent) {
        sent = true;
        await s.sendMessage("second"); // the turn is over, its files aren't noted yet
      }
      return endTurn(id);
    };
    await send(s, "first");
    for (let i = 0; i < 200 && !(await fs.readFile(path.join(work, "a.txt"), "utf8").catch(() => "")); i++) await new Promise((r) => setTimeout(r, 10));
    expect(await fs.readFile(path.join(work, "a.txt"), "utf8")).toBe("second ran\n");
    for (let i = 0; i < 200 && s.summary.status !== "idle"; i++) await new Promise((r) => setTimeout(r, 10));
    expect(s.summary.queued).toBe(0);
    await done();
  });

  it("puts files and the conversation back to before a message, and says what changed after it", async () => {
    const { s, work, send, users, epoch, done } = await setup({
      first: [{ tool: { name: "write_file", input: { path: "a.txt", content: "v1\n" } } }],
      second: [
        { tool: { name: "write_file", input: { path: "a.txt", content: "v2\n" } } },
        { tool: { name: "bash", input: { command: "echo hi > b.txt" } } },
        { tool: { name: "bash", input: { command: "rm keep.txt" } } },
      ],
    });
    await fs.writeFile(path.join(work, "a.txt"), "v0\n");
    await fs.writeFile(path.join(work, "keep.txt"), "kept\n");
    await send(s, "first");
    expect(await fs.readFile(path.join(work, "a.txt"), "utf8")).toBe("v1\n");
    const contextAfterFirst = epoch(s).messages.length;
    await send(s, "second");
    expect(await fs.readFile(path.join(work, "b.txt"), "utf8")).toBe("hi\n");

    const second = users(s)[1]!;
    const info = await s.rewindInfo(second.id);
    expect(info).toMatchObject({ files: 3, commands: 2, canRewindConversation: true });

    const r = await s.rewind(second.id, "both");
    expect(r.text).toBe("second");
    expect(await fs.readFile(path.join(work, "a.txt"), "utf8")).toBe("v1\n");
    await expect(fs.access(path.join(work, "b.txt"))).rejects.toThrow();
    // What a command deleted comes back too.
    expect(r.lost).toEqual([]);
    expect(await fs.readFile(path.join(work, "keep.txt"), "utf8")).toBe("kept\n");
    expect(users(s).map((u) => u.text)).toEqual(["first"]);
    expect(epoch(s).messages.length).toBe(contextAfterFirst);
    expect(s.summary.messages).toBe(1);
    await done();
  });

  it("rewinds only the conversation, or only the files", async () => {
    const { s, work, send, users, done } = await setup({
      one: [{ tool: { name: "write_file", input: { path: "c.txt", content: "one\n" } } }],
    });
    await send(s, "one");
    const one = users(s)[0]!;
    await s.rewind(one.id, "files");
    await expect(fs.access(path.join(work, "c.txt"))).rejects.toThrow();
    expect(users(s)).toHaveLength(1);
    await fs.writeFile(path.join(work, "c.txt"), "mine\n");
    await s.rewind(one.id, "conversation");
    expect(users(s)).toHaveLength(0);
    expect(await fs.readFile(path.join(work, "c.txt"), "utf8")).toBe("mine\n");
    await done();
  });

  it("keeps a turn's tool results when rewinding a message that steered it", async () => {
    const { s, send, users, epoch, done } = await setup({ go: [{ tool: { name: "bash", input: { command: "echo x > x.txt" } } }] });
    await send(s, "go");
    // A message that arrived while tools ran rides with their results.
    const x = s as unknown as { marks: Record<string, unknown>; items: ChatItem[]; truncateBefore(i: number): void };
    const e = epoch(s);
    const resultsAt = e.messages.findIndex((m) => m.role === "user" && Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result"));
    (e.messages[resultsAt]!.content as unknown[]).push({ type: "text", text: "New message from the user while you were working:" }, { type: "text", text: "also y" });
    const steerId = "it_steer";
    x.items.splice(x.items.findIndex((it) => it.kind === "tool_call") + 1, 0, { kind: "user", id: steerId, ts: "", text: "also y" });
    x.marks[steerId] = { epoch: 1, at: resultsAt, steer: 1 };
    await s.rewind(steerId, "conversation");
    expect(users(s).map((u) => u.text)).toEqual(["go"]);
    expect(epoch(s).messages.at(-1)!.content).toEqual([expect.objectContaining({ type: "tool_result" })]);
    await done();
  });

  it("forks from a message: the new conversation ends just before it", async () => {
    const { m, s, send, users, done } = await setup({});
    await send(s, "a");
    await send(s, "b");
    const fork = await m.fork(s.id, users(s)[1]!.id);
    expect(fork.summary.title).toBe("Pool size 2");
    expect(users(fork).map((u) => u.text)).toEqual(["a"]);
    expect(users(s)).toHaveLength(2);
    await done();
  });
});

describe("the plan", () => {
  it("is set by the agent's plan tool, kept in the conversation, and rewound with it", async () => {
    const steps = [
      { text: "Find why workers time out", status: "done" },
      { text: "Raise the pool size", status: "in_progress" },
      { text: "Watch the rollout", status: "pending" },
    ];
    const { s, send, users, done } = await setup({
      start: [{ tool: { name: "plan", input: { steps } } }],
      more: [{ tool: { name: "plan", input: { steps: steps.map((x) => ({ ...x, status: "done" })) } } }],
    });
    await send(s, "start");
    expect(s.summary.plan?.steps).toEqual(steps);
    await send(s, "more");
    expect(s.summary.plan?.steps.every((x) => x.status === "done")).toBe(true);
    await s.rewind(users(s)[1]!.id, "conversation");
    expect(s.summary.plan?.steps).toEqual(steps);
    await s.rewind(users(s)[0]!.id, "conversation");
    expect(s.summary.plan).toBeUndefined();
    await done();
  });

  it("closes by itself with its last step, even while the agent still works", () => {
    const plan = (source: "agent" | "playbook", ...statuses: ("pending" | "in_progress" | "done")[]) => ({ source, steps: statuses.map((status, i) => ({ text: `step ${i}`, status })), updatedAt: "" });
    expect(planVisible(plan("agent", "done", "done", "in_progress"), true)).toBe(true);
    expect(planVisible(plan("agent", "done", "done", "pending"), false)).toBe(true);
    expect(planVisible(plan("agent", "done", "done", "done"), true)).toBe(false);
    expect(planVisible(plan("agent", "done", "pending"), true)).toBe(false); // too short to show
    // A playbook's list has only the steps reached so far: all done between two steps.
    expect(planVisible(plan("playbook", "done", "done", "done"), true)).toBe(true);
    expect(planVisible(plan("playbook", "done", "done", "done"), false)).toBe(false);
  });

  it("is refused to sub-agents, and cleared by an empty list", async () => {
    const set = vi.fn();
    const t = planTool({ set });
    expect((await t.run({ steps: [] }, { toolUseId: "x" } as never)).text).toBe("Plan cleared.");
    expect(set).toHaveBeenLastCalledWith(undefined);
    expect(planFromItems([{ kind: "tool_call", id: "t", ts: "", name: "plan", source: "builtin", input: { steps: [{ text: "a", status: "done" }] }, inputPreview: "", status: "done", parentId: "ag" }])).toBeUndefined();
  });
});
