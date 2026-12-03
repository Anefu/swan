import { promises as fs } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { paths } from "./settings.js";
import { lookup, render, TriggerManager } from "./triggers.js";
import type { PersonaStore } from "./personas.js";
import { PersonaSchema } from "./personas.js";

describe("watcher templates", () => {
  it("looks up paths and converts page URLs to API URLs", () => {
    const ctx = { item: { fields: { summary: "Fix it" }, n: 3 }, mr: { url: "https://gitlab.example.com/platform/api/-/merge_requests/482" } };
    expect(lookup(ctx, "item.fields.summary")).toBe("Fix it");
    expect(render("{{item.fields.summary}} #{{ item.n }} {{nope.x}}", ctx)).toBe("Fix it #3 ");
    expect(render("{{gitlabApi mr.url}}/notes", ctx)).toBe("https://gitlab.example.com/api/v4/projects/platform%2Fapi/merge_requests/482/notes");
    expect(render("{{githubApi u}}", { u: "https://github.com/o/r/pull/5" })).toBe("https://api.github.com/repos/o/r/issues/5");
  });
});

describe("watchers", () => {
  const setup = async (responses: (() => { code: number; stdout: string; stderr: string })[]) => {
    for (const d of ["triggers"]) await fs.rm(path.join(paths.home, d), { recursive: true, force: true });
    const cfg = PersonaSchema.parse({
      name: "W",
      watchers: [
        { name: "notes", every: "1m", get: "https://gitlab.example.com/api/v4/projects/1/merge_requests/1/notes", items: "", id: "id", skip: { system: true }, prompt: "{{item.author}}: {{item.body}}" },
      ],
      unattended: { maxTurnsPerDay: 1 },
    });
    const personas = { get: () => ({ id: "w", config: cfg }), list: () => [{ id: "w", config: cfg }] } as unknown as PersonaStore;
    const fired: { label: string; prompt: string }[] = [];
    const argvs: string[][] = [];
    const m = new TriggerManager({
      personas,
      pollExec: async (_p, argv) => {
        argvs.push(argv);
        return responses.shift()!();
      },
    });
    m.playbooks = { triggers: async () => [], start: async () => {}, startPrompt: async (_p, prompt, o) => void fired.push({ label: o.label, prompt }) };
    return { m, fired, argvs };
  };
  const ok = (items: unknown[]) => () => ({ code: 0, stdout: JSON.stringify(items), stderr: "" });

  it("records on the first check, then starts one turn for what's new, within the daily limit", async () => {
    const { m, fired, argvs } = await setup([
      ok([{ id: 1, author: "sam", body: "old" }]),
      ok([{ id: 1, author: "sam", body: "old" }, { id: 2, author: "lee", body: "LGTM" }, { id: 3, system: true, body: "bot" }]),
      ok([{ id: 4, author: "kim", body: "one more" }]),
    ]);
    await m.runNow("w", "notes");
    expect(fired).toEqual([]);
    expect(argvs[0]!.at(-1)).toBe("https://gitlab.example.com/api/v4/projects/1/merge_requests/1/notes");
    await m.runNow("w", "notes");
    expect(fired).toEqual([{ label: "watcher notes · 1 new", prompt: "lee: LGTM" }]);
    await m.runNow("w", "notes");
    expect(fired).toHaveLength(1); // the daily limit is 1
    expect((await m.info("w")).triggers[0]!.lastError).toMatch(/triggered runs for today/);
  });

  it("backs off after a failure and says why", async () => {
    const { m } = await setup([() => ({ code: 22, stdout: "", stderr: "curl: (22) The requested URL returned error: 401" })]);
    await m.runNow("w", "notes");
    const t = (await m.info("w")).triggers[0]!;
    expect(t.failures).toBe(1);
    expect(t.lastError).toMatch(/401/);
    expect(new Date(t.nextRun!).getTime()).toBeGreaterThan(Date.now() + 60_000);
  });

  it("that repeated over the tracker say what to do instead, and the persona still loads", async () => {
    const { m } = await setup([]);
    (m as unknown as { d: { personas: PersonaStore } }).d.personas = { get: () => ({ id: "w", config: PersonaSchema.parse({ name: "W", watchers: [{ name: "notes", every: "1m", forEach: { tracker: { kind: "mr" } }, get: "{{tracker.url}}", prompt: "x" }] }) }) } as unknown as PersonaStore;
    await m.runNow("w", "notes");
    expect((await m.info("w")).triggers[0]!.lastError).toMatch(/tracker, which Swan no longer has/);
  });

  it("tests a watcher without recording or starting anything", async () => {
    const { m, fired } = await setup([ok([{ id: 7, author: "sam", body: "hi" }])]);
    const r = await m.test("w", "notes");
    expect(r).toMatchObject({ checked: 1, items: 1, matching: [{ label: "7", text: "sam: hi" }] });
    expect(fired).toEqual([]);
    expect((await m.info("w")).triggers[0]!.lastRun).toBeNull();
  });
});

describe("reminders", () => {
  it("run once when due, late if need be, and never again", async () => {
    for (const d of ["triggers"]) await fs.rm(path.join(paths.home, d), { recursive: true, force: true });
    const cfg = PersonaSchema.parse({ name: "R", schedules: [{ name: "call", once: "2026-01-05 17:00", prompt: "Remind the user to call Sam." }] });
    const personas = { get: () => ({ id: "r", config: cfg }), list: () => [{ id: "r", config: cfg }] } as unknown as PersonaStore;
    const fired: string[] = [];
    const m = new TriggerManager({ personas, pollExec: async () => ({ code: 0, stdout: "", stderr: "" }) });
    m.playbooks = { triggers: async () => [], start: async () => {}, startPrompt: async (_p, prompt) => void fired.push(prompt) };
    const tick = () => (m as unknown as { tick(): Promise<void> }).tick();
    await tick();
    const idle = () => vi.waitFor(() => expect((m as unknown as { running: Set<string> }).running.size).toBe(0));
    await idle();
    await tick();
    expect(fired).toEqual(["Remind the user to call Sam."]);
    expect((await m.info("r")).triggers[0]).toMatchObject({ nextRun: null });
    expect(() => PersonaSchema.parse({ name: "R", schedules: [{ name: "x", once: "5pm", prompt: "p" }] })).toThrow(/local date and time/);
  });
});

describe("turns between conversations", () => {
  it("share the persona's pause and daily limit", async () => {
    await fs.rm(path.join(paths.home, "triggers"), { recursive: true, force: true });
    const cfg = PersonaSchema.parse({ name: "W", unattended: { maxTurnsPerDay: 1 } });
    const personas = { get: () => ({ id: "w", config: cfg }), list: () => [{ id: "w", config: cfg }] } as unknown as PersonaStore;
    const m = new TriggerManager({ personas, pollExec: async () => ({ code: 0, stdout: "", stderr: "" }) });
    await m.setPaused("w", true);
    expect(await m.spendTurn("w")).toContain("paused");
    await m.setPaused("w", false);
    expect(await m.spendTurn("w")).toBeNull();
    expect(await m.spendTurn("w")).toContain("maxTurnsPerDay");
    expect((await m.info("w")).turnsToday).toBe(1);
  });
});

describe("playbook triggers (meta.on)", () => {
  const setup = async (on: Record<string, unknown>[], responses: (() => { code: number; stdout: string; stderr: string })[] = []) => {
    for (const d of ["triggers"]) await fs.rm(path.join(paths.home, d), { recursive: true, force: true });
    const cfg = PersonaSchema.parse({ name: "P", unattended: { maxTurnsPerDay: 5 } });
    const personas = { get: () => ({ id: "p", config: cfg }), list: () => [{ id: "p", config: cfg }] } as unknown as PersonaStore;
    const started: { playbook: string; inputs: Record<string, unknown>; label: string }[] = [];
    const m = new TriggerManager({ personas, pollExec: async () => responses.shift()!() });
    let refuse: string | null = null;
    m.playbooks = {
      triggers: async () => on.map((o) => ({ playbook: "shepherd", on: { inputs: {}, items: "", id: "id", ...o } as never })),
      start: async (_p, playbook, inputs, origin) => {
        if (refuse) throw new Error(refuse);
        started.push({ playbook, inputs, label: origin.label });
      },
      startPrompt: async () => {},
    };
    return { m, started, refuseWith: (r: string | null) => (refuse = r) };
  };

  it("a schedule starts a run with its inputs", async () => {
    const { m, started } = await setup([{ name: "nightly", at: "02:00", inputs: { ticket: "PROJ-1" } }]);
    await m.runNow("p", "shepherd.nightly");
    expect(started).toEqual([{ playbook: "shepherd", inputs: { ticket: "PROJ-1" }, label: "schedule shepherd.nightly" }]);
    expect((await m.info("p")).triggers[0]).toMatchObject({ name: "shepherd.nightly", type: "schedule", summary: "Runs shepherd · Every day at 02:00" });
  });

  it("a watcher starts one run per new item, its inputs from the item", async () => {
    const ok = (items: unknown[]) => () => ({ code: 0, stdout: items.map((i) => JSON.stringify(i)).join("\n"), stderr: "" });
    const { m, started } = await setup([{ name: "new-tickets", every: "5m", run: ["jira", "list"], id: "key", inputs: { ticket: "{{item.key}}", priority: 2 } }], [ok([{ key: "A-1" }]), ok([{ key: "A-1" }, { key: "A-2" }, { key: "A-3" }])]);
    await m.runNow("p", "shepherd.new-tickets");
    expect(started).toEqual([]); // the first check records what is there
    await m.runNow("p", "shepherd.new-tickets");
    expect(started.map((s) => s.inputs)).toEqual([
      { ticket: "A-2", priority: 2 },
      { ticket: "A-3", priority: 2 },
    ]);
    expect(started[0]!.label).toBe("watcher shepherd.new-tickets · A-2");
  });

  it("tries items again whose run couldn't start, or that were too many at once", async () => {
    const items = (n: number) => () => ({ code: 0, stdout: Array.from({ length: n }, (_, i) => JSON.stringify({ key: `A-${i}` })).join("\n"), stderr: "" });
    const { m, started, refuseWith } = await setup([{ name: "new", every: "5m", run: ["jira"], id: "key", inputs: { ticket: "{{item.key}}" } }], [items(1), items(3), items(3), items(9), items(9)]);
    await m.runNow("p", "shepherd.new");
    refuseWith("shepherd changed outside Swan.");
    await m.runNow("p", "shepherd.new");
    expect(started).toEqual([]);
    refuseWith(null);
    await m.runNow("p", "shepherd.new");
    expect(started.map((s) => s.inputs.ticket)).toEqual(["A-1", "A-2"]);
    expect((await m.info("p")).triggers[0]!.lastError).toBeNull();
    await m.runNow("p", "shepherd.new"); // at most 5 a day here: three start, three stay new
    expect(started).toHaveLength(5);
    expect((await m.info("p")).triggers[0]!.lastError).toMatch(/reached its 5/);
    await m.runNow("p", "shepherd.new");
    expect((await m.info("p")).triggers[0]!.lastError).toMatch(/reached its 5/);
  });

  it("says why a run didn't start (changed outside Swan)", async () => {
    const { m, refuseWith } = await setup([{ name: "nightly", every: "1h", inputs: {} }]);
    refuseWith("shepherd changed outside Swan. Review the change in the persona's Playbooks settings and approve it before it runs.");
    await m.runNow("p", "shepherd.nightly");
    expect((await m.info("p")).triggers[0]!.lastError).toMatch(/Not started: shepherd changed outside Swan/);
  });
});
