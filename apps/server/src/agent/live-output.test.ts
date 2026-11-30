import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { LIVE_OUTPUT_INTERVAL_MS } from "@ph/shared";
import { LiveOutputBuffer } from "./live-output.js";
import { PermissionPolicy } from "./permissions.js";
import { SessionManager, type SessionDeps } from "./session.js";
import { builtinTools, zodTool, type ToolContext } from "./tools.js";

afterEach(() => vi.useRealTimers());

function collect(opts: ConstructorParameters<typeof LiveOutputBuffer>[1] = {}) {
  const sent: { text: string; dropped: number }[] = [];
  const b = new LiveOutputBuffer((text, dropped) => sent.push({ text, dropped }), opts);
  return { b, sent, all: () => sent.map((s) => s.text).join("") };
}

describe("live output", () => {
  it("sends at most one message per interval, in order", () => {
    vi.useFakeTimers();
    const { b, sent, all } = collect({ intervalMs: 150 });
    for (let i = 0; i < 50; i++) b.push("stdout", `line ${i}\n`);
    b.push("stderr", "warn\n");
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(150);
    expect(sent).toHaveLength(1);
    expect(all()).toContain("line 0\n");
    expect(all()).toContain("line 49\nwarn\n");
    b.push("stdout", "more\n");
    vi.advanceTimersByTime(149);
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sent[1]!.text).toBe("more\n");
    expect(b.snapshot().text).toBe(all());
  });

  it("keeps only the last part and counts what it dropped", () => {
    vi.useFakeTimers();
    const { b, sent } = collect({ max: 100, intervalMs: 10 });
    b.push("stdout", "a".repeat(80));
    vi.advanceTimersByTime(10);
    b.push("stdout", "b".repeat(80));
    vi.advanceTimersByTime(10);
    expect(b.snapshot()).toEqual({ text: "a".repeat(20) + "b".repeat(80), dropped: 60 });
    expect(sent.at(-1)).toEqual({ text: "b".repeat(80), dropped: 60 });
    // A flood between two sends: only its end is kept or sent.
    b.push("stdout", "c".repeat(10_000));
    vi.advanceTimersByTime(10);
    expect(b.snapshot()).toEqual({ text: "c".repeat(100), dropped: 10_060 });
    expect(sent.at(-1)!.text).toBe("c".repeat(100));
  });

  it("rewrites credential values, even split across chunks, and never sends part of one", () => {
    vi.useFakeTimers();
    const secret = "ghp_REALSECRETVALUE123";
    const { b, all } = collect({ values: [{ secret, placeholder: "[credential gh/token]" }], intervalMs: 10 });
    b.push("stdout", "token=ghp_REAL");
    vi.advanceTimersByTime(10);
    expect(all()).toBe("token=");
    expect(all()).not.toContain("ghp_");
    b.push("stdout", "SECRETVALUE123 done\n");
    vi.advanceTimersByTime(10);
    expect(all()).toBe("token=[credential gh/token] done\n");
    // A prefix that turns out not to be one is let through once the rest arrives.
    b.push("stdout", "ghp_RE");
    vi.advanceTimersByTime(10);
    b.push("stdout", "D\n");
    vi.advanceTimersByTime(10);
    expect(all().endsWith("ghp_RED\n")).toBe(true);
    // Encoded forms too.
    b.push("stderr", `b64 ${Buffer.from(secret).toString("base64")}\n`);
    vi.advanceTimersByTime(10);
    expect(all()).not.toContain(Buffer.from(secret).toString("base64"));
    expect(b.snapshot().text).not.toContain(secret);
  });

  it("never splits a value when a flood is cut", () => {
    vi.useFakeTimers();
    const secret = "S3CR3T-VALUE-XYZ";
    const { b, all } = collect({ values: [{ secret, placeholder: "[x]" }], max: 40, intervalMs: 10 });
    // The cut point (length - max) falls inside the value: it goes whole, not half.
    b.push("stdout", "y".repeat(35) + secret + "z".repeat(34));
    vi.advanceTimersByTime(10);
    expect(all()).not.toMatch(/VALUE|XYZ|S3CR/);
  });

  it("sends nothing after close", () => {
    vi.useFakeTimers();
    const { b, sent } = collect({ intervalMs: 10 });
    b.push("stdout", "x");
    b.close();
    vi.advanceTimersByTime(50);
    b.push("stdout", "y");
    vi.advanceTimersByTime(50);
    expect(sent).toEqual([]);
  });
});

describe("the bash tool", () => {
  it("takes a description and passes live output on, with the result as before", async () => {
    const bash = builtinTools().find((t) => t.name === "bash")!;
    expect((bash.inputSchema as { properties: Record<string, unknown> }).properties.description).toBeDefined();
    expect(bash.description).toContain("Always give a `description`");
    expect(bash.validate({ command: "ls", description: "List files" })).toEqual({ ok: true, value: { command: "ls", description: "List files" } });
    const seen: string[] = [];
    const runtime = {
      execShell: async (_c: string, _cmd: string, o: { onOutput?: (s: "stdout" | "stderr", t: string) => void }) => {
        o.onOutput?.("stdout", "one\n");
        o.onOutput?.("stderr", "two\n");
        return { code: 0, stdout: "one\n", stderr: "two\n", timedOut: false, truncated: false };
      },
    };
    const out = await bash.run({ command: "x" }, { runtime, container: "c", workdir: "/w", signal: new AbortController().signal, outputLimit: 1000, bashTimeoutMs: 1000, toolUseId: "t", onOutput: (s: string, t: string) => seen.push(`${s}:${t}`) } as unknown as ToolContext);
    expect(seen).toEqual(["stdout:one\n", "stderr:two\n"]);
    expect(out.text).toBe("one\n[stderr]\ntwo\n[exit code 0]");
  });
});

// A session running a bash call: the window gets its output while it runs, a late window the tail so far.
function setup() {
  const persona = {
    id: "p",
    folders: [],
    errors: [],
    config: { skills: [], model: undefined, connections: {}, permissions: { default: "allow", allow: [], ask: [], deny: [] }, unattended: { allow: [], credentials: {}, maxTurnsPerDay: 30 } },
  };
  const connections = Object.assign(new EventEmitter(), { resolve: (ref: string) => (ref === "gh/token" ? { value: "ghp_REALSECRETVALUE123", hosts: ["api.github.com"] } : undefined) });
  const deps = {
    personas: { get: (id: string) => (id === "p" ? persona : undefined) },
    settings: { defaultModel: { provider: "fake", id: "m" }, toolOutputLimit: 10_000 },
    proxy: { register: vi.fn(), unregister: vi.fn() } as Record<string, unknown>,
    connections,
    broadcast: vi.fn(),
    onApprovalsChanged: vi.fn(),
    providers: { releaseSession: vi.fn() },
    runtime: { stopSession: vi.fn(async () => {}) },
    diffs: { removeSession: vi.fn(async () => {}) },
    attachments: { removeSession: vi.fn(async () => {}) },
  } as unknown as SessionDeps;
  const m = new SessionManager(deps);
  const s = m.create("p") as unknown as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  s.container = "c";
  s.creds.namedRefs = () => ["gh/token"];
  let print!: (t: string) => void;
  let finish!: () => void;
  const bash = zodTool({
    name: "bash",
    description: "Shell.",
    schema: z.object({ command: z.string(), description: z.string().optional() }),
    preview: (i) => i.command,
    run: (_i, ctx) =>
      new Promise((resolve) => {
        print = (t) => ctx.onOutput?.("stdout", t);
        finish = () => resolve({ text: "final result" });
      }),
  });
  s.liveTools = new Map([[bash.name, bash]]);
  const policy = new PermissionPolicy({ default: "allow", allow: [], ask: [], deny: [] }, []);
  const outputs = () => (deps.broadcast as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).filter((e) => e.type === "item.output");
  return { m, s, policy, outputs, print: (t: string) => print(t), finish: () => finish(), done: async () => { for (const x of m.list()) await m.remove(x.id); } };
}

describe("a session's running commands", () => {
  it("labels the call with its description and streams its output, redacted, to subscribers", async () => {
    const { s, policy, outputs, print, finish, done } = setup();
    const p = s.runOne({ id: "tu1", name: "bash", input: { command: "make", description: "Build the project" } }, policy, new AbortController().signal, false);
    await vi.waitFor(() => expect(s.live.has("tu1")).toBe(true));
    expect(s.items.find((i: { id: string }) => i.id === "tu1")).toMatchObject({ description: "Build the project", status: "running" });
    print("step 1\n");
    print("token ghp_REALSECRETVALUE123\n");
    await vi.waitFor(() => expect(outputs().length).toBeGreaterThan(0), { timeout: LIVE_OUTPUT_INTERVAL_MS * 10 });
    const sent = outputs();
    expect(sent.every((e) => e.sessionId === s.id && e.itemId === "tu1")).toBe(true);
    expect(sent.map((e) => e.text).join("")).toBe("step 1\ntoken [credential gh/token]\n");

    // A window that opens the conversation now gets the tail so far with the snapshot.
    expect(s.liveOutput()).toEqual({ tu1: { text: "step 1\ntoken [credential gh/token]\n", dropped: 0 } });

    finish();
    await p;
    expect(s.liveOutput()).toEqual({});
    expect(s.items.find((i: { id: string }) => i.id === "tu1")).toMatchObject({ status: "done", output: "final result" });
    // Nothing more once it ended.
    const n = outputs().length;
    await new Promise((r) => setTimeout(r, LIVE_OUTPUT_INTERVAL_MS * 2));
    expect(outputs()).toHaveLength(n);
    await done();
  });

  it("streams a sub-agent's commands too, and keeps no description on calls from scripts", async () => {
    const { s, policy, outputs, print, finish, done } = setup();
    const p = s.runOne({ id: "tu2", name: "bash", input: { command: "ls", description: "List" } }, policy, new AbortController().signal, false, "tu_agent");
    await vi.waitFor(() => expect(s.live.has("tu2")).toBe(true));
    print("x\n");
    await vi.waitFor(() => expect(outputs().some((e) => e.itemId === "tu2")).toBe(true), { timeout: LIVE_OUTPUT_INTERVAL_MS * 10 });
    expect(s.items.find((i: { id: string }) => i.id === "tu2")).toMatchObject({ parentId: "tu_agent", description: "List" });
    finish();
    await p;
    const q = s.runOne({ id: "tu3", name: "bash", input: { command: "ls", description: "List" } }, policy, new AbortController().signal, false, undefined, undefined, "tu_outer");
    await vi.waitFor(() => expect(s.live.has("tu3")).toBe(true));
    finish();
    await q;
    expect(s.items.find((i: { id: string }) => i.id === "tu3").description).toBeUndefined();
    await done();
  });
});
