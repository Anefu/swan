import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import path from "node:path";
import { beforeAll, expect, it, vi } from "vitest";
import type { ModelChoice } from "@ph/shared";
import { paths } from "../settings.js";
import { ITEMS_WINDOW, Session, SessionManager, type SessionDeps } from "./session.js";
import { trashFile } from "./trash.js";

beforeAll(() => fs.mkdir(paths.sessions, { recursive: true }));

function setup() {
  const config = {
    name: "P",
    instructions: "",
    skills: [],
    network: { allow: [] },
    connections: {},
    model: { provider: "fake", id: "a", effort: "high" } as ModelChoice,
    memory: { autoBrief: false, briefTokens: 0, autoDream: false },
    permissions: { default: "allow", allow: [], ask: [], deny: [] },
  };
  const persona = { id: "p", folders: [], errors: [], config };
  const asked: { model: string; effort?: string; first: string }[] = [];
  const deps = {
    personas: { get: () => persona, list: () => [persona], namedRefs: () => [] },
    skills: { get: () => undefined },
    memory: { latestCheckpoint: vi.fn(async () => null), addCheckpoint: vi.fn(async () => {}), brief: vi.fn(async () => "") },
    settings: { defaultModel: { provider: "fake", id: "m" }, providers: { fake: { type: "openai" } }, rolloverStrategy: "retrieval", contextLimitTokens: 200_000, rolloverAt: 0.75, toolOutputLimit: 10_000 },
    usage: { record: vi.fn(), setContext: vi.fn() },
    proxy: { register: vi.fn(), unregister: vi.fn() },
    connections: Object.assign(new EventEmitter(), { usable: () => undefined }),
    broadcast: vi.fn(),
    onApprovalsChanged: vi.fn(),
    providers: {
      releaseSession: vi.fn(),
      contextBudget: vi.fn(async () => undefined),
      runTurn: vi.fn(async (_p: string, r: { model: string; effort?: string; messages: unknown[] }) => {
        asked.push({ model: r.model, effort: r.effort, first: JSON.stringify(r.messages[0]) });
        return { content: [{ type: "text", text: "ok" }], toolUses: [], stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } };
      }),
    },
    runtime: { stopSession: vi.fn(async () => {}) },
    diffs: { removeSession: vi.fn(async () => {}), copySession: vi.fn(async () => {}) },
    attachments: { removeSession: vi.fn(async () => {}), copySession: vi.fn(async () => {}) },
  } as unknown as SessionDeps;
  const m = new SessionManager(deps);
  const ready = (s: Session) => Object.assign(s as unknown as Record<string, unknown>, { liveTools: new Map(), container: "c", ensureStarted: async () => {}, restartIfDue: async () => {}, workdir: "/w" });
  const open = () => {
    const s = m.create("p");
    ready(s);
    return s;
  };
  const send = async (s: Session, text: string) => {
    const n = asked.length;
    await s.sendMessage(text);
    for (let i = 0; (s as unknown as { loopRunning: boolean }).loopRunning && i < 400; i++) await new Promise((r) => setTimeout(r, 5));
    return asked.slice(n).map((a) => `${a.model} ${a.effort}`);
  };
  return { m, deps, config, open, send, ready, asked };
}

type Files = { items: { id: string; kind: string; text?: string }[]; itemsPage(before?: string, limit?: number): { items: { id: string }[]; earlier: number }; epochs: { n: number; archived?: boolean; messages: unknown[] }[]; marks: Record<string, unknown> };
const x = (s: Session) => s as unknown as Files & { persist(): Promise<void> };
const fileOf = (id: string) => path.join(paths.sessions, `${id}.json`);
const dirOf = (id: string) => path.join(paths.sessions, id);
const size = async (f: string) => (await fs.stat(f)).size;

it("saves a small main file and appends what changed, and loads the same conversation", async () => {
  const { m, deps, open, send } = setup();
  const s = open();
  await send(s, "hello");
  await x(s).persist();
  expect(JSON.parse(await fs.readFile(fileOf(s.id), "utf8"))).not.toHaveProperty("items");
  const whole = await size(path.join(dirOf(s.id), "items.json"));
  await send(s, "again");
  await x(s).persist();
  expect(await size(path.join(dirOf(s.id), "items.json"))).toBe(whole); // not written again
  const logged = (await fs.readFile(path.join(dirOf(s.id), "items.log"), "utf8")).trim().split("\n").map((l) => JSON.parse(l).kind);
  expect(logged).toContain("user");
  const loaded = await Session.load(deps, fileOf(s.id));
  expect(x(loaded).items.map((it) => it.id)).toEqual(x(s).items.map((it) => it.id));
  for (const c of m.list("p")) await m.remove(c.id, true);
});

it("keeps earlier contexts in their own files, and rewinds into one", async () => {
  const { m, deps, open, send } = setup();
  const s = open();
  await send(s, "first");
  await send(s, "more");
  s.setModel({ provider: "fake", id: "b" }); // a new context
  await send(s, "second");
  await x(s).persist();
  expect(x(s).epochs.map((e) => [e.n, !!e.archived, e.messages.length > 0])).toEqual([[1, true, false], [2, false, true]]);
  const one = JSON.parse(await fs.readFile(path.join(dirOf(s.id), "epoch-1.json"), "utf8"));
  expect(one.messages).toHaveLength(4);
  // Forked from before "more": the fork goes on in the first context, read back from its file.
  const more = x(s).items.find((it) => it.kind === "user" && it.text === "more")!;
  const f = await m.fork(s.id, more.id);
  expect(x(f).epochs.map((e) => [e.n, !!e.archived])).toEqual([[1, false]]);
  expect(x(f).epochs[0]!.messages).toEqual(one.messages.slice(0, 2));
  expect((await Session.load(deps, fileOf(s.id))).summary.epoch).toBe(2);
  for (const c of m.list("p")) await m.remove(c.id, true);
});

it("splits a conversation saved whole by an earlier Swan, once", async () => {
  const { m, deps, open, send } = setup();
  const s = open();
  await send(s, "first");
  s.setModel({ provider: "fake", id: "b" });
  await send(s, "second");
  await x(s).persist();
  const id = s.id;
  // As Swan before 0.7.5 saved it: one file with everything.
  const full = { ...JSON.parse(await fs.readFile(fileOf(id), "utf8")), version: 2, items: x(s).items };
  full.epochs[0] = JSON.parse(await fs.readFile(path.join(dirOf(id), "epoch-1.json"), "utf8"));
  await m.remove(id, true);
  await fs.writeFile(fileOf(id), JSON.stringify(full));
  const m2 = new SessionManager(deps);
  await m2.loadAll();
  const main = JSON.parse(await fs.readFile(fileOf(id), "utf8"));
  expect(main.version).toBe(3);
  expect(main.epochs[0]).toMatchObject({ n: 1, archived: true, messages: [] });
  expect(JSON.parse(await fs.readFile(path.join(dirOf(id), "items.json"), "utf8"))).toHaveLength(full.items.length);
  await m2.remove(id, true);
  for (const c of m.list("p")) await m.remove(c.id, true);
});

it("goes to the trash and comes back with its folder", async () => {
  const { m, open, send } = setup();
  const s = open();
  await send(s, "hello");
  await x(s).persist();
  await m.remove(s.id);
  expect(await fs.stat(trashFile(s.id).replace(/\.json$/, "")).then(() => true)).toBe(true);
  const back = await m.restore(s.id);
  expect(x(back).items.some((it) => it.kind === "user")).toBe(true);
  expect(await fs.stat(path.join(dirOf(s.id), "items.json")).then(() => true)).toBe(true);
  await m.remove(s.id, true);
  expect(await fs.stat(dirOf(s.id)).then(() => true, () => false)).toBe(false);
});

it("gives a client the latest page of events, from the start of a turn, and earlier ones on request", async () => {
  const { m, open } = setup();
  const s = open();
  const items = x(s).items;
  for (let i = 0; i < 700; i++) items.push({ id: `i${i}`, kind: i % 50 === 0 ? "user" : "notice", text: "" } as never);
  const last = x(s).itemsPage();
  expect(last.items.length).toBeGreaterThanOrEqual(ITEMS_WINDOW);
  expect(last.items[0]).toMatchObject({ kind: "user" });
  expect(last.earlier + last.items.length).toBe(700);
  const before = x(s).itemsPage(last.items[0]!.id);
  expect(before.earlier + before.items.length).toBe(last.earlier);
  for (const c of m.list("p")) await m.remove(c.id, true);
});

it("keeps where pastes are in a sent message, moved by what trim() took off", async () => {
  const { open, send } = setup();
  const s = open();
  await s.sendMessage("  look:\n\nlong log", [], "steer", [], [{ at: 9, length: 8 }, { at: 40, length: 3 }]);
  for (let i = 0; (s as unknown as { loopRunning: boolean }).loopRunning && i < 400; i++) await new Promise((r) => setTimeout(r, 5));
  const item = x(s).items.find((it) => it.kind === "user") as { text: string; pastes?: { at: number; length: number }[] };
  expect(item.pastes).toEqual([{ at: 7, length: 8 }]);
  expect(item.text.slice(7, 15)).toBe("long log");
  void send;
});
