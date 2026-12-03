// Trying again after an error: what a review of it found. Nothing with effects runs twice unasked, and a goal isn't lost.
import { describe, expect, it } from "vitest";
import { harness, pbOf } from "./goal-harness.js";
import { StepError, TemporaryError } from "./runner.js";

const ok = { code: 0, stdout: "", stderr: "" };
const bad = { ...ok, code: 1 };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
type H = Awaited<ReturnType<typeof harness>>;
type Run = Awaited<ReturnType<H["make"]>>;
const paused = (h: H, run: Run) => h.until(() => run.summary.need?.kind === "paused", "it to pause");
const stateMeta = (s: string) => `{ name: "t", inputs: { ticket: "string" }, goal: { from: "ticket" }, state: { ${s} } }`;

describe("trying again makes the call that failed", () => {
  it("and not a push that finished beside it", async () => {
    const ran: string[] = [];
    let html = true;
    const h = await harness("const [a] = await Promise.all([run`view`.json(), run`git push`]); return a.n;", {
      command: async (r) => (r.started(), ran.push(r.line), r.line === "view" ? (await wait(20), { ...ok, stdout: html ? "<html>" : '{"n":1}' }) : ok),
    });
    const run = await h.make();
    const done = run.start();
    await paused(h, run);
    html = false;
    run.resume();
    await done;
    expect(run.summary.result).toBe(1);
    expect([...ran].sort()).toEqual(["git push", "view", "view"]);
  });

  it("which for a check that threw is the check, not a command before it", async () => {
    const ran: string[] = [];
    let good = false;
    const h = await harness("await run`git push`; return await agent({ prompt: 'build', output: { ok: 'boolean' }, check: { review: async () => (await agent({ prompt: 'review', output: { ok: 'boolean' } })).ok }, tries: 1, stuck: 'throw' });", {
      command: async (r) => (r.started(), ran.push(r.line), ok),
      agent: async (r) => (ran.push(r.prompt), { value: { ok: r.prompt === "build" || good }, turns: 1 }),
    });
    const run = await h.make();
    const done = run.start();
    await paused(h, run);
    good = true;
    run.resume();
    await done;
    expect(run.summary.status, run.summary.statusDetail).toBe("done");
    expect(ran).toEqual(["git push", "build", "review", "review"]);
  });

  it("and asks before repeating what finished after it", async () => {
    const ran: string[] = [];
    let fail = true;
    const h = await harness(
      "const rs = await Promise.allSettled([run`lint`, (async () => { await run`build`; await run`git push`; })()]); const b = rs.find((r) => r.status === 'rejected'); if (b) throw b.reason; return 1;",
      { command: async (r) => (r.started(), ran.push(r.line), r.line === "build" ? await wait(30) : 0, r.line === "lint" && fail ? bad : ok) },
    );
    const run = await h.make();
    const done = run.start();
    await paused(h, run);
    fail = false;
    run.resume();
    await h.until(() => run.summary.need?.kind === "ask", "the question");
    expect(run.summary.need).toMatchObject({ what: "It already ran: git push", options: ["Use its result", "Run it again"] });
    run.reply(run.summary.need!.id, { option: "Use its result" });
    await done;
    expect(run.summary.result).toBe(1);
    expect([...ran].sort()).toEqual(["build", "git push", "lint", "lint"]);
  });

  it("as a corrected playbook has it, also with another branch open", async () => {
    for (const body of ["await run`build`; await run`CMD`; return 1;", "await run`build`; await Promise.all([agent({ prompt: 'slow', output: { ok: 'boolean' } }), run`CMD`]); return 1;"]) {
      const ran: string[] = [];
      let hang = true;
      const h = await harness(body.replace("CMD", "npm tets"), {
        command: async (r) => (r.started(), ran.push(r.line), r.line === "npm tets" ? bad : ok),
        agent: (r) => (hang ? new Promise((_res, rej) => r.signal.addEventListener("abort", () => rej(new StepError("stopped", "stopped")))) : Promise.resolve({ value: { ok: true }, turns: 1 })),
      });
      const run = await h.make();
      const done = run.start();
      await paused(h, run);
      hang = false;
      h.setLatest(await pbOf(body.replace("CMD", "npm test")));
      run.resume();
      await done;
      expect(run.summary.status, run.summary.statusDetail).toBe("done");
      expect(ran).toEqual(["build", "npm tets", "npm test"]);
    }
  });

  it("which for playbook() is a new run of it", async () => {
    const ids: string[] = [];
    let n = 0;
    const h = await harness("return (await playbook('kid', {})).value;", {
      playbook: async (_n, _i, _s, o) => {
        ids.push(o?.id ?? "new");
        await o!.started(`k${++n}`);
        return n === 1 ? { status: "failed", reason: "flaky" } : { status: "done", value: 2 };
      },
    });
    const run = await h.make();
    const done = run.start();
    await paused(h, run);
    run.resume();
    await done;
    expect(run.summary.result).toBe(2);
    expect(ids).toEqual(["new", "new"]);
  });

  it("with parallel branches of several calls answered in the order they were", async () => {
    const ran: string[] = [];
    let fail = true;
    const h = await harness("const a = async () => { await run`a1`; await run`a2`; }; const b = async () => { await run`b1`; await run`b2`; }; await Promise.all([a(), b()]); await run`end`; return 1;", {
      command: async (r) => (r.started(), ran.push(r.line), r.line === "a1" ? await wait(40) : 0, r.line === "end" && fail ? bad : ok),
    });
    const run = await h.make();
    const done = run.start();
    await paused(h, run);
    fail = false;
    run.resume();
    await done;
    expect(run.summary.status, run.summary.statusDetail).toBe("done");
    expect([...ran].sort()).toEqual(["a1", "a2", "b1", "b2", "end", "end"]);
  });
});

describe("a limit reached inside an agent step", () => {
  it("is raised by Go on, and not by an automatic retry", async () => {
    const meta = `{ name: "t", inputs: { ticket: "string" }, goal: { from: "ticket" }, limits: { turns: 10 } }`;
    const max: number[] = [];
    const h = await harness("return await agent({ prompt: 'p', output: { ok: 'boolean' } });", { agent: async (r) => { max.push(r.maxTurns); if (max.length < 3) throw new StepError("turns used", "limit", r.maxTurns); return { value: { ok: true }, turns: 1 }; } }, meta);
    const run = await h.make();
    const done = run.start();
    await paused(h, run);
    run.resume();
    await h.until(() => max.length === 2 && run.summary.need?.kind === "paused", "the second time");
    run.resume();
    await done;
    expect(max).toEqual([10, 10, 10]);
    expect(run.summary.limits.turns).toBe(30);
  });
});

describe("a restart while a goal waits", () => {
  it("with an error after a checkpoint changes nothing until you try again", async () => {
    const ran: string[] = [];
    let fail = true;
    const h = await harness("if (!state.n) { state.n = 1; await checkpoint(); } await run`git push`; await run`bad`; return 1;", { command: async (r) => (r.started(), ran.push(r.line), r.line === "bad" && fail ? bad : ok) }, stateMeta('n: "number = 0"'));
    const one = await h.make();
    void one.start();
    await paused(h, one);
    expect(one.summary.need!.detail).toMatch(/from its last checkpoint/);
    one.detach();
    const two = await h.make();
    const done = two.start();
    await paused(h, two);
    await wait(40);
    expect([...ran].sort()).toEqual(["bad", "git push"]);
    fail = false;
    two.resume();
    await done;
    expect(two.summary.result).toBe(1);
  });

  it("keeps the failure, not the branches it ended, and still says a cut-off command may have finished", async () => {
    const ran: string[] = [];
    let fail = true;
    const h = await harness("await Promise.all([run`git push`, run`bad`]); return 1;", {
      command: (r) => {
        r.started();
        ran.push(r.line);
        if (r.line === "git push" && fail) return new Promise((res) => r.signal.addEventListener("abort", () => res({ ...ok, code: 137 })));
        return wait(20).then(() => (fail ? bad : ok));
      },
    });
    const one = await h.make();
    void one.start();
    await paused(h, one);
    one.detach();
    await h.files.flush();
    fail = false;
    const two = await h.make();
    const done = two.start();
    await h.until(() => /git push/.test(two.summary.need?.what ?? ""), "the question about the push");
    expect(two.summary.need).toMatchObject({ action: "Run it again", detail: "It may have finished." });
    expect([...ran].sort()).toEqual(["bad", "git push"]);
    two.stop();
    await done;
  });

  it("stays paused when you paused it", async () => {
    const ran: string[] = [];
    const h = await harness("await run`a`; await run`git push`; return 1;", { command: async (r) => (r.started(), ran.push(r.line), await wait(30), ok) });
    const one = await h.make();
    void one.start();
    await h.until(() => ran.length === 1, "a");
    one.pause();
    await wait(60);
    one.detach();
    const two = await h.make();
    const done = two.start();
    await wait(60);
    expect([two.summary.status, ran]).toEqual(["paused", ["a"]]);
    two.resume();
    await done;
    expect(ran).toEqual(["a", "git push"]);
  });

  it("stays on hold when a command was still running, and asks about it once you resume", async () => {
    const ran: string[] = [];
    const h = await harness("await run`git push`; return 1;", { command: async (r) => (r.started(), ran.push(r.line), ran.length === 1 ? await new Promise(() => {}) : ok) as never });
    const one = await h.make();
    void one.start();
    await h.until(() => ran.length === 1, "the push");
    one.pause();
    one.detach();
    const two = await h.make();
    const done = two.start();
    await wait(60);
    expect([two.summary.status, two.summary.need]).toEqual(["paused", undefined]);
    two.resume();
    await paused(h, two);
    expect(two.summary.need).toMatchObject({ action: "Run it again" });
    two.resume();
    await done;
    expect(ran).toEqual(["git push", "git push"]);
  });

  it("asks nothing new while you have it on hold", async () => {
    const ran: string[] = [];
    const h = await harness("await run`a`; return (await ask('Go?', { options: ['Yes'] })).option;", { command: async (r) => (r.started(), ran.push(r.line), await wait(30), ok) });
    const run = await h.make();
    const done = run.start();
    await h.until(() => ran.length === 1, "a");
    run.pause();
    await wait(80);
    expect([run.summary.status, run.summary.need]).toEqual(["paused", undefined]);
    run.resume();
    await h.until(() => !!run.summary.need, "the question");
    run.reply(run.summary.need!.id, { option: "Yes" });
    await done;
    expect(run.summary.result).toBe("Yes");
  });

  it("is still on hold after you answer an agent that was at work", async () => {
    const ran: string[] = [];
    let pause = () => {};
    const h = await harness("await agent({ prompt: 'x', output: { ok: 'boolean' } }); await run`b`; return 1;", {
      agent: async (r) => (pause(), await r.goal!.ask({ question: "Which?", options: ["One"] }), { value: { ok: true }, turns: 1 }),
      command: async (r) => (r.started(), ran.push(r.line), ok),
    });
    const run = await h.make();
    pause = () => run.pause();
    const done = run.start();
    await h.until(() => !!run.summary.need, "the question");
    expect(run.summary.need).toMatchObject({ kind: "question" });
    run.reply(run.summary.need!.id, { option: "One" });
    await wait(60);
    expect([run.summary.status, run.summary.statusDetail, ran]).toEqual(["paused", "Paused by you", []]);
    run.resume();
    await done;
    expect(ran).toEqual(["b"]);
  });

  it("doesn't call a command once more while Swan is quitting, nor ask about one that never got through", async () => {
    let n = 0;
    const h = await harness("await run`git push`; return 1;", { command: async (r) => { r.started(); if (++n === 1) throw new TemporaryError("no such host", true); return ok; } });
    const one = await h.make();
    void one.start();
    await h.until(() => one.summary.status === "sleeping", "the retry");
    one.detach();
    await wait(30);
    expect(n).toBe(1);
    const two = await h.make();
    await two.start();
    expect([two.summary.result, n]).toEqual([1, 2]);
  });
});

describe("what else must not be lost", () => {
  it("a comment, when the step it was for never began", async () => {
    const got: string[][] = [];
    const h = await harness("await run`x`; await agent({ prompt: 'p', output: { ok: 'boolean' } }); return 1;", {
      command: async (r) => (r.started(), await wait(40), ok),
      agent: async (r) => { got.push(r.notes); if (got.length === 1) throw new TemporaryError("The sandbox couldn't start", true); return { value: { ok: true }, turns: 1 }; },
    });
    const run = await h.make();
    const done = run.start();
    await h.until(() => run.working, "the command");
    await run.comment("use the v2 API");
    await h.until(() => run.summary.status === "sleeping", "the retry");
    run.wake();
    await done;
    expect(got).toEqual([["use the v2 API"], ["use the v2 API"]]);
  });

  it("the state, when a corrected version adds a field", async () => {
    const h = await harness("state.n = 1; await checkpoint(); nope();", {}, stateMeta('n: "number = 0"'));
    const run = await h.make();
    const done = run.start();
    await paused(h, run);
    h.setLatest(await pbOf("state.list.push('x'); await checkpoint(); return state;", stateMeta('n: "number = 0", list: "string[] = []"')));
    run.resume();
    await done;
    expect(run.summary.result).toEqual({ n: 1, list: ["x"] });
  });

  it("a run from before 0.7.1 with suggest() in its record", async () => {
    const h = await harness("await suggest({ title: 'x' }); await run`next`; return 1;");
    const run = await h.make();
    await h.files.appendRecord({ seq: 0, kind: "suggest", key: "deadbeefdeadbeef", at: "x", done: true, result: "sg_1" });
    await run.start();
    expect(run.summary.status, run.summary.statusDetail).toBe("done");
  });
});
