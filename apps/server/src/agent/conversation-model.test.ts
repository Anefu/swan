import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import path from "node:path";
import { beforeAll, expect, it, vi } from "vitest";
import type { ModelChoice } from "@ph/shared";
import { paths } from "../settings.js";
import { Session, SessionManager, type SessionDeps } from "./session.js";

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

it("changes the model of one conversation and no other", async () => {
  const { m, config, open, send, asked } = setup();
  const [one, two, empty] = [open(), open(), open()];
  expect(await send(one, "hello")).toEqual(["a high"]);
  expect(await send(two, "hello")).toEqual(["a high"]);

  one.setModel({ provider: "fake", id: "b", effort: "low" });
  expect(await send(one, "again")).toEqual(["b low"]);
  expect(asked.at(-1)!.first).toContain("Carried over from earlier"); // a new context, told what came before
  expect(one.summary).toMatchObject({ epoch: 2, model: { provider: "fake", id: "b" } });
  expect(await send(two, "again")).toEqual(["a high"]);
  expect(two.summary.epoch).toBe(1);

  // Only the effort: the same context goes on.
  one.setModel({ provider: "fake", id: "b" });
  expect(await send(one, "more")).toEqual(["b undefined"]);
  expect(one.summary.epoch).toBe(2);

  // The persona's model is for conversations that haven't started.
  config.model = { provider: "fake", id: "c" };
  expect(await send(two, "more")).toEqual(["a high"]);
  expect(await send(empty, "hello")).toEqual(["c undefined"]);
  expect((await m.fork(one.id)).summary.ownModel).toEqual({ provider: "fake", id: "b" });
  for (const s of m.list("p")) await m.remove(s.id, true);
});

it("keeps it over a restart, and conversations from before go on with the model they last used", async () => {
  const { m, deps, config, open, send, ready } = setup();
  const s = open();
  await send(s, "hello");
  s.setModel({ provider: "fake", id: "b", effort: "low" });
  await (s as unknown as { persist(): Promise<void> }).persist();
  const file = path.join(paths.sessions, `${s.id}.json`);
  const loaded = await Session.load(deps, file);
  ready(loaded);
  expect(await send(loaded, "again")).toEqual(["b low"]);

  const old = JSON.parse(await fs.readFile(file, "utf8"));
  delete old.summary.ownModel;
  Object.assign(old, { version: 2, items: loaded.items }); // saved whole, as before 0.7.5
  const last = old.epochs.at(-1).model.id as string;
  await fs.writeFile(`${file}.old`, JSON.stringify(old));
  config.model = { provider: "fake", id: last, effort: "high" };
  expect((await Session.load(deps, `${file}.old`)).summary.ownModel).toEqual({ provider: "fake", id: last, effort: "high" });
  config.model = { provider: "fake", id: "c", effort: "high" };
  expect((await Session.load(deps, `${file}.old`)).summary.ownModel).toEqual({ provider: "fake", id: last });
  await m.remove(s.id, true);
});
