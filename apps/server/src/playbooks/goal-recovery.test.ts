// A goal may be days old when something goes wrong: errors and limits wait for the user, and going on
// doesn't repeat what is done.
import { describe, expect, it } from "vitest";
import { harness, pbOf } from "./goal-harness.js";
import { HostError } from "./engine.js";
import { StepError, TemporaryError, type AgentRequest } from "./runner.js";
import { runCase } from "./testing.js";

const ok = { code: 0, stdout: "", stderr: "" };
const agentOk = { value: { ok: true }, turns: 1 };

describe("an error nothing catches", () => {
  it("pauses the goal, and trying again makes only the call that failed once more", async () => {
    const ran: string[] = [];
    let token = false;
    const h = await harness("await run`plan`; await agent({ prompt: 'build', output: { ok: 'boolean' } }); const m = await run`glab mr view`.json(); await run`after`; return m.state;", {
      command: async (r) => (r.started(), ran.push(r.line), r.line === "glab mr view" ? (token ? { ...ok, stdout: '{"state":"merged"}' } : { code: 1, stdout: "", stderr: "401 Unauthorized" }) : ok),
    });
    const run = await h.make();
    const done = run.start();
    await h.until(() => run.summary.status === "paused", "it to pause");
    expect(run.summary.need).toMatchObject({ kind: "paused", action: "Try again", what: expect.stringMatching(/401 Unauthorized/) });
    run.resume();
    await h.until(() => ran.length === 3 && run.summary.status === "paused", "it to fail again");
    // A restart asks again, since the same moment.
    const since = run.summary.need!.since;
    run.detach();
    const two = await h.make();
    const ended = two.start();
    await h.until(() => !!two.summary.need, "it to pause after the restart");
    expect(two.summary.need!.since).toBe(since);
    token = true;
    two.resume();
    await ended;
    expect(two.summary.result).toBe("merged");
    expect(ran).toEqual(["plan", "glab mr view", "glab mr view", "glab mr view", "after"]);
    void done;
  });

  it("runs a command again whose answer was no good, and asks again after you denied one", async () => {
    let n = 0;
    const h = await harness("const m = await run`glab mr view`.json(); await run`push`; return m.state;", {
      command: async (r) => {
        if (r.line === "push" && ++n === 2) throw new HostError("ApprovalError", "The user denied it.");
        r.started();
        return { ...ok, stdout: r.line === "push" ? "" : ++n === 1 ? "<html>Sign in</html>" : '{"state":"opened"}' };
      },
    });
    const run = await h.make();
    const done = run.start();
    await h.until(() => /not JSON/.test(run.summary.need?.what ?? ""), "the bad answer");
    n = 0;
    n++;
    run.resume();
    await h.until(() => /denied/.test(run.summary.need?.what ?? "") || run.summary.status === "done", "the denial");
    run.resume();
    await done;
    expect(run.summary.result).toBe("opened");
  });

  it("in the playbook itself goes on with its corrected version, unless that takes another path", async () => {
    const ran: string[] = [];
    const env = { command: async (r: { line: string; started: () => void }) => (r.started(), ran.push(r.line), ok) };
    const h = await harness("await run`one`; return nope();", env);
    const run = await h.make();
    const done = run.start();
    await h.until(() => run.summary.status === "paused", "it to pause");
    expect(run.summary.need).toMatchObject({ detail: expect.stringMatching(/corrected version/) });
    h.setLatest(await pbOf("await run`zero`; await run`one`; return 'other';"));
    run.resume();
    await h.until(() => run.summary.status === "paused" && run.detail().iterations[0]!.steps.some((s) => /takes another path/.test(s.label)), "it to go back");
    const fixed = await pbOf("await run`one`; await run`two`; return 'fixed';");
    h.setLatest(fixed);
    run.resume();
    await done;
    expect(run.summary).toMatchObject({ status: "done", result: "fixed", hash: fixed.hash });
    expect(ran).toEqual(["one", "two"]);
  });

  it("in one branch ends the others, and they are made again with it", async () => {
    const ran: string[] = [];
    let fail = true;
    const h = await harness("const [a, b] = await Promise.all([run`bad`, agent({ prompt: 'slow', output: { ok: 'boolean' } })]); return b.ok;", {
      command: async (r) => (r.started(), ran.push(r.line), fail ? { ...ok, code: 1 } : ok),
      agent: (r) => {
        ran.push("agent");
        return fail ? new Promise((_res, rej) => r.signal.addEventListener("abort", () => rej(new StepError("stopped", "stopped")))) : Promise.resolve(agentOk);
      },
    });
    const run = await h.make();
    const done = run.start();
    await h.until(() => run.summary.status === "paused", "it to pause");
    fail = false;
    run.resume();
    await done;
    expect(run.summary.result).toBe(true);
    expect(ran.filter((x) => x === "bad")).toHaveLength(2);
    expect(ran.filter((x) => x === "agent")).toHaveLength(2);
  });

  it("still fails a playbook that isn't a goal", async () => {
    expect((await runCase(await pbOf("await run`x`;", `{ name: "t" }`), { name: "x", fakes: [{ run: "x", code: 1 }] })).status).toBe("failed");
    const o = await runCase(await pbOf("await run`x`; return 1;"), { name: "x", inputs: { ticket: "x" }, fakes: [{ run: "x", code: 1 }, { paused: "*exited with 1*" }, { run: "x" }] });
    expect([o.status, o.result]).toEqual(["done", 1]);
  });
});

describe("a model provider's trouble", () => {
  it("is waited out three times, then waits for you; the agent goes on in its context each time", async () => {
    const asked: AgentRequest[] = [];
    let down = true;
    const h = await harness("return await agent({ prompt: 'build', output: { ok: 'boolean' } });", {
      agent: async (r) => {
        asked.push(r);
        if (down) throw new StepError("Copilot: rate limited", "temporary", 7, asked.length === 1 ? ["use UTC"] : []);
        return agentOk;
      },
    });
    const run = await h.make();
    const done = run.start();
    for (let i = 1; i <= 3; i++) {
      await h.until(() => asked.length === i && run.summary.status === "sleeping", `try ${i}`);
      expect(run.summary.need).toBeUndefined();
      expect(run.summary.waitingOn!.what).toMatch(/rate limited\. Trying again/);
      if (i === 1) await run.comment("use UTC");
      run.wake();
    }
    await h.until(() => run.summary.status === "paused", "it to wait for the user");
    expect(run.summary.turnsUsed).toBe(28);
    down = false;
    run.resume();
    await done;
    expect(run.summary.waitingOn).toBeUndefined();
    expect(new Set(asked.map((r) => r.keep)).size).toBe(1);
    expect(asked[0]!.followUp).toBeUndefined();
    expect(asked[1]!.followUp).toMatch(/provider failed while you were working/);
    expect(asked[1]!.notes).toEqual(["use UTC"]);
    expect(asked[2]!.notes).toEqual([]);
  });

  it("isn't waited out for a command that may have worked", async () => {
    let n = 0;
    const h = await harness("await run`push`;", { command: async (r) => { if (!n++) throw new TemporaryError("502 Bad Gateway"); r.started(); return ok; } });
    const run = await h.make();
    const done = run.start();
    await h.until(() => run.summary.status === "paused", "it to pause");
    run.resume();
    await done;
    expect(n).toBe(2);
  });
});

describe("a goal's limits", () => {
  it("wait for you to say go on, and then give as much again", async () => {
    let n = 0;
    const meta = `{ name: "t", inputs: { ticket: "string" }, goal: { from: "ticket" }, limits: { turns: 2 } }`;
    const h = await harness("for (let i = 0; i < 3; i++) await agent({ prompt: 'p', output: { ok: 'boolean' } }); return 'ok';", { agent: async () => (n++, agentOk) }, meta);
    const run = await h.make();
    const done = run.start();
    await h.until(() => run.summary.status === "paused", "the limit");
    expect(run.summary.need).toMatchObject({ action: "Go on", what: expect.stringMatching(/2 agent turns/) });
    expect(n).toBe(2);
    run.resume();
    await done;
    expect(run.summary).toMatchObject({ result: "ok", limits: { turns: 4 } });
  });

  it("let a step go on in its context when it used up its own turns", async () => {
    const asked: AgentRequest[] = [];
    const h = await harness("return await agent({ prompt: 'p', output: { ok: 'boolean' }, limits: { turns: 5 } });", {
      agent: async (r) => {
        if (asked.push(r) === 1) throw new StepError("the step's 5 turns are used", "limit", 5);
        return agentOk;
      },
    });
    const run = await h.make();
    const done = run.start();
    await h.until(() => run.summary.need?.action === "Go on", "the limit");
    run.resume();
    await done;
    expect(asked[1]).toMatchObject({ keep: asked[0]!.keep, followUp: expect.stringMatching(/Finish the work/) });
  });
});

describe("polling", () => {
  it("with until() leaves one round in the record, and goes on after a restart", async () => {
    let polls = 0;
    let clock = Date.parse("2026-01-05T09:00:00Z");
    const h = await harness("const m = await run`glab mr view`.json().until((m) => m.n >= 300, { every: '30s', timeout: '3d' }); await run`after`; return m.n;", {
      now: () => clock,
      wait: async (t) => void (clock = Math.max(clock, t)),
      command: async (r) => (r.started(), r.line === "after" ? ok : { ...ok, stdout: JSON.stringify({ n: ++polls }) }),
    });
    const run = await h.make();
    void run.start();
    await h.until(() => polls > 250, "some polling");
    run.detach();
    await h.files.flush();
    expect((await h.files.loadRecord()).length).toBeLessThanOrEqual(4);
    const two = await h.make();
    await two.start();
    expect(two.summary.statusDetail).toBe("300");
    expect(two.summary.result).toBe(300);
    expect((await h.files.loadRecord()).map((e) => e.kind)).toEqual(["now", "run", "run"]);
  });

  it("that takes too long can be given as long again", async () => {
    let done = false;
    let clock = Date.parse("2026-01-05T09:00:00Z");
    const h = await harness("return await run`x`.text().until((t) => t === 'ok', { every: '1m', timeout: '5m' });", { now: () => clock, wait: async (t) => void (clock = Math.max(clock, t)), command: async (r) => (r.started(), { ...ok, stdout: done ? "ok" : "no" }) });
    const run = await h.make();
    const ended = run.start();
    await h.until(() => run.summary.status === "paused", "the timeout");
    done = true;
    run.resume();
    await ended;
    expect(run.summary.result).toBe("ok");
  });
});

describe("a check that can't pass", () => {
  it("can be left out for the rest of the goal", async () => {
    const step = "await agent({ prompt: 'build', output: { ok: 'boolean' }, check: { lint: () => run`lint`, e2e: () => run`e2e` }, tries: 1 });";
    const o = await runCase(await pbOf(step + step), {
      name: "x",
      inputs: { ticket: "x" },
      fakes: [{ agent: "build", output: { ok: true }, repeat: true }, { run: "lint", code: 1, stdout: "broken on main" }, { run: "e2e", repeat: true }, { ask: "lint still failing after 1 try", option: "Go on without lint" }],
    });
    expect(o.status, o.detail).toBe("done");
    expect(o.calls).toEqual(["agent build", "run lint", "ask lint still failing after 1 try", "run e2e", "agent build", "run e2e"]);
  });
});

describe("a comment", () => {
  it("made while checks run reaches the agent that fixes them, also when the playbook reads comments()", async () => {
    const asked: AgentRequest[] = [];
    let check!: () => void;
    let n = 0;
    const h = await harness("await agent({ prompt: 'build', output: { ok: 'boolean' }, check: { e2e: () => run`e2e` } }); return await comments();", {
      agent: async (r) => (asked.push(r), agentOk),
      command: async (r) => (r.started(), ++n === 1 ? (await new Promise<void>((res) => (check = res)), { ...ok, code: 1 }) : ok),
    });
    const run = await h.make();
    const done = run.start();
    await h.until(() => n === 1, "the check");
    await run.comment("use the v2 API");
    check();
    await done;
    expect(asked[1]!.notes).toEqual(["use the v2 API"]);
    expect(run.summary.result).toEqual([]);
  });
});
