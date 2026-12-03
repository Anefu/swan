import { promises as fs } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkoutOf, enterStage, goalOf, nextStage, openStages, setStages } from "./goal.js";
import { GOAL, harness, pbOf } from "./goal-harness.js";
import type { AgentRequest } from "./runner.js";
import { parsePlaybook } from "./source.js";
import { runCase } from "./testing.js";

const show = (g: { stages: { name: string; status: string }[] }) => g.stages.map((s) => `${s.name}:${s.status}`).join(" ");

describe("a goal's stages", () => {
  it("start with the playbook's, and the agent's go where it says", async () => {
    let g = goalOf(await pbOf(""), { ticket: "PROJ-1" })!;
    expect(g.title).toBe("PROJ-1");
    g = enterStage(g, "Plan");
    g = setStages(g, ["API", "Dashboard"]);
    expect(show(g)).toBe("Plan:current API:todo Dashboard:todo Review:todo MR:todo");
    const a = nextStage(g, false);
    expect(a.name).toBe("API");
    // What has begun stays; the rest is the agent's to change.
    g = setStages(a.goal, ["Docs", "Dashboard"]);
    expect(show(g)).toBe("Plan:done API:current Docs:todo Dashboard:todo Review:todo MR:todo");
    expect(openStages(g)).toEqual(["Docs", "Dashboard"]);
    expect(() => setStages(g, ["review"])).toThrow(/already a stage "review"/);
    expect(() => setStages(g, ["x".repeat(60)])).toThrow(/too long/);
    expect(() => setStages(g, Array.from({ length: 30 }, (_, i) => `s${i}`))).toThrow(/at most 20/);
    g = nextStage(nextStage(g, false).goal, false).goal;
    const last = nextStage(g, false);
    expect(last.name).toBeNull();
    expect(show(enterStage(last.goal, "Review"))).toBe("Plan:done API:done Docs:done Dashboard:done Review:current MR:todo");
  });

  it("are all the agent's when the playbook names none, and grow at the end", async () => {
    let g = goalOf(await pbOf("", `{ name: "t", inputs: { x: "string" }, goal: { from: "x" } }`), { x: "Tidy up" })!;
    g = nextStage(setStages(g, ["One"]), false).goal;
    g = setStages(nextStage(g, false).goal, ["Two"]);
    expect(show(g)).toBe("One:done Two:todo");
  });

  it("give the agent's stage again after a restart from the top, and mark what was never reached", async () => {
    let g = setStages(enterStage(goalOf(await pbOf(""), { ticket: "x" })!, "Plan"), ["A", "B"]);
    g = nextStage(g, false).goal;
    expect(nextStage(g, true).name).toBe("A");
    expect(show(enterStage(g, "MR"))).toBe("Plan:done A:done B:skipped Review:skipped MR:current");
  });

  it("a goal starts from one input, and names its branch after it", async () => {
    await expect(pbOf("", `{ name: "t", inputs: { a: "string", b: "string" }, goal: { from: "a" } }`)).rejects.toThrow(/starts from "a" alone/);
    await expect(pbOf("", `{ name: "t", goal: { from: "a" } }`)).rejects.toThrow(/no input "a"/);
    const pb = await pbOf("", `{ name: "t", inputs: { ticket: "string", repo: "string = api" }, goal: { from: "ticket", repo: "\${inputs.repo}" } }`);
    expect(checkoutOf(pb, { ticket: "PROJ-12", repo: "api" }, "run_abcdef123")).toEqual({ repo: "api", branch: "proj-12" });
    expect(checkoutOf(pb, { ticket: "Drop $(rm -rf /) the ..old column!", repo: "api" }, "run_1")!.branch).toBe("drop-rm-rf-the-old-column");
    expect(checkoutOf(pb, { ticket: "???", repo: "api" }, "run_abcdef123")!.branch).toBe("goal-def123");
  });
});

const CHECKED = "return await agent({ prompt: 'build', output: { ok: 'boolean' }, check: { unit: () => run`unit`, e2e: run`e2e` }, tries: 3 });";

describe("agent() checks", () => {
  it("sends a failure back to the same agent and runs every check again", async () => {
    const o = await runCase(await pbOf(CHECKED), {
      name: "x",
      inputs: { ticket: "x" },
      fakes: [{ agent: "build", output: { ok: true }, repeat: true }, { run: "unit", repeat: true }, { run: "e2e", code: 1, stdout: "expected 2 but was 3" }, { run: "e2e" }],
    });
    expect(o.status, o.detail).toBe("done");
    expect(o.result).toEqual({ ok: true });
    expect(o.calls).toEqual(["agent build", "run unit", "run e2e", "fix e2e", "run unit", "run e2e"]);
  });

  it("waits as stuck after the last try, and goes on with what the user says", async () => {
    let told = "";
    const o = await runCase(await pbOf(CHECKED.replace("tries: 3", "tries: 1")), {
      name: "x",
      inputs: { ticket: "x" },
      fakes: [{ agent: "build", output: { ok: true } }, { agent: "build", fn: (r) => ((told = (r as { followUp: string }).followUp), { ok: true }) }, { run: "unit", code: 2, stderr: "no such module" }, { run: "unit" }, { run: "e2e" }, { ask: "unit still failing after 1 try", comment: "install it first" }],
    });
    expect(o.status, o.detail).toBe("done");
    expect(o.calls).toEqual(["agent build", "run unit", "ask unit still failing after 1 try", "fix unit", "run unit", "run e2e"]);
    expect(told).toContain("no such module");
    expect(told).toContain("install it first");
  });

  it("can throw CheckError instead, and a mistake in a check isn't a failed check", async () => {
    const thrown = await pbOf("try { await agent({ prompt: 'b', output: { ok: 'boolean' }, check: { unit: async () => (await run`unit`.nothrow()) }, tries: 2, stuck: 'throw' }); } catch (e) { return [e.name, e.check, e.output]; }");
    const o = await runCase(thrown, { name: "x", inputs: { ticket: "x" }, fakes: [{ agent: "b", output: { ok: true }, repeat: true }, { run: "unit", code: 1, stdout: "bad", repeat: true }] });
    expect(o.result).toEqual(["CheckError", "unit", "bad"]);
    const typo = await pbOf("await agent({ prompt: 'b', output: { ok: 'boolean' }, check: { unit: () => nope() } });");
    const p = await runCase(typo, { name: "x", inputs: { ticket: "x" }, fakes: [{ agent: "b", output: { ok: true }, repeat: true }] });
    expect(p.detail).toMatch(/nope/);
    expect((await runCase(await pbOf("await agent({ prompt: 'b', output: { ok: 'boolean' }, check: {} });"), { name: "x", inputs: { ticket: "x" } })).detail).toMatch(/named checks/);
  });
});

describe("asking the user", () => {
  it("waits with the question, takes one of its answers, and records the wait", async () => {
    const h = await harness("const a = await ask('Approve the plan', { detail: 'the plan', options: ['Approve', 'Send back'] }); return a;");
    const run = await h.make();
    const done = run.start();
    await h.until(() => !!run.summary.need, "the question");
    const need = run.summary.need!;
    expect(need).toMatchObject({ kind: "ask", what: "Approve the plan", detail: "the plan", options: ["Approve", "Send back"] });
    expect(run.summary.status).toBe("waiting");
    expect(() => run.reply(need.id, { option: "Merge it" })).toThrow(/isn't one of the answers/);
    expect(() => run.reply("ask_old", { option: "Approve" })).toThrow(/isn't waiting for that/);
    expect(() => run.reply(need.id, {})).toThrow(/Choose an answer/);
    run.reply(need.id, { option: "Send back", comment: "Keep the old field" });
    await done;
    expect(run.summary.result).toEqual({ option: "Send back", comment: "Keep the old field" });
    expect(run.summary.need).toBeUndefined();
    expect(h.waits).toMatchObject([{ kind: "ask", what: "Approve the plan", runId: "run_1" }]);
  });

  it("asks again after a restart, since the same moment, and not what was answered", async () => {
    const h = await harness("const a = await ask('One', { options: ['x', 'y'] }); const b = await ask('Two', { options: ['x', 'y'] }); return [a.option, b.option];");
    const one = await h.make();
    void one.start();
    await h.until(() => one.summary.need?.what === "One", "the first question");
    one.reply(one.summary.need!.id, { option: "x" });
    await h.until(() => one.summary.need?.what === "Two", "the second question");
    const since = one.summary.need!.since;
    one.detach();
    expect(h.waits).toHaveLength(1);
    const two = await h.make();
    const done = two.start();
    await h.until(() => two.summary.need?.what === "Two", "the question again");
    expect(two.summary.need!.since).toBe(since);
    two.reply(two.summary.need!.id, { option: "y" });
    await done;
    expect(two.summary.result).toEqual(["x", "y"]);
  });

  it("keeps an answer given after a checkpoint when the body starts again from the top", async () => {
    const meta = GOAL.replace(`inputs:`, `state: { n: "number = 0" }, inputs:`);
    const h = await harness("if (!state.n) { state.n = 1; await checkpoint(); } const a = await ask('Go?', { options: ['Go'] }); await run`work`; return a.option;", { command: async (r) => (r.started(), new Promise(() => {})) }, meta);
    const one = await h.make();
    void one.start();
    await h.until(() => !!one.summary.need, "the question");
    one.reply(one.summary.need!.id, { option: "Go" });
    await h.until(() => one.working, "the command");
    one.detach();
    const two = await h.make();
    void two.start();
    await h.until(() => two.working || !!two.summary.need, "the command again");
    expect(two.summary.need).toBeUndefined();
    two.stop();
  });

  it("makes a watcher's run attended from an answer to the next question", async () => {
    const seen: boolean[] = [];
    const h = await harness("await run`a`; await ask('Go?', { options: ['Go'] }); await run`b`; await ask('More?', { options: ['No'], timeout: '1h' }); await run`c`;", { command: async (r) => (seen.push(r.unattended), r.started(), { code: 0, stdout: "", stderr: "" }), reply: async (n) => (n.what === "Go?" ? { option: "Go" } : null) }, GOAL, "watcher");
    const run = await h.make();
    await run.start();
    expect(run.summary.status, run.summary.statusDetail).toBe("done");
    expect(seen).toEqual([true, false, true]);
  });

  it("shows an approval a step waits on, and a pause on an error", async () => {
    let go!: () => void;
    const h = await harness("await run`helm diff x`;", { command: async (r) => (await new Promise<void>((res) => (go = res)), r.started(), { code: 0, stdout: "", stderr: "" }) });
    const run = await h.make();
    const done = run.start();
    await h.until(() => run.working, "the command");
    run.approvalsChanged([{ sessionId: "s", personaId: "p", toolUseId: "tu_1", name: "bash", inputPreview: "helm diff x", rule: "ask", since: new Date().toISOString() }]);
    expect(run.summary.need).toMatchObject({ id: "tu_1", kind: "approval", what: "helm diff x", tool: "bash" });
    run.approvalsChanged([]);
    expect(run.summary.need).toBeUndefined();
    expect(h.waits).toMatchObject([{ kind: "approval", what: "helm diff", command: true }]);
    go();
    await done;
  });
});

describe("a named agent", () => {
  it("keeps one context across its steps, and works on one at a time", async () => {
    const asked: AgentRequest[] = [];
    const h = await harness(
      `const go = (as, prompt) => agent({ as, prompt, output: { ok: "boolean" } });
await go("builder", "one"); await go(undefined, "fresh"); await go("builder", "two"); await go("docs", "three");
try { await Promise.all([go("builder", "a"), go("builder", "b")]); } catch (e) { return e.message; }`,
      { agent: async (r) => (asked.push(r), { value: { ok: true }, turns: 1 }) },
    );
    const run = await h.make();
    await run.start();
    expect(run.summary.result).toMatch(/"builder" is already working/);
    const [one, fresh, two, three] = asked;
    expect(two!.keep).toBe(one!.keep);
    expect([one!.next, two!.next, fresh!.next]).toEqual([true, true, undefined]);
    expect(new Set([one!.keep, fresh!.keep, three!.keep]).size).toBe(3);
    expect((await runCase(await pbOf("await agent({ as: 'The Builder', prompt: 'x', output: { ok: 'boolean' } });"), { name: "x", inputs: { ticket: "x" } })).detail).toMatch(/lowercase/);
  });
});

describe("what the user says", () => {
  it("is passed on as theirs, apart from what it answers; picking an answer alone isn't", async () => {
    const said: unknown[] = [];
    let n = 0;
    const h = await harness("await ask('Approve the plan', { options: ['Approve', 'Send back'] }); await ask('Approve the plan', { options: ['Approve', 'Send back'] }); await agent({ prompt: 'x', output: { ok: 'boolean' } });", {
      said: (o) => said.push(o),
      reply: async (q) => (q.kind === "question" ? { option: "UTC" } : ++n === 1 ? { option: "Send back", comment: "Never change the public API" } : { option: "Approve" }),
      agent: async (r) => (await r.goal!.ask({ question: "Which time zone?", options: ["UTC", "Local"] }), { value: { ok: true }, turns: 1 }),
    });
    await (await h.make()).start();
    expect(said).toEqual([
      { asked: "Approve the plan", detail: undefined, chose: "Send back", text: "Never change the public API" },
      { asked: "Which time zone?", detail: undefined, chose: undefined, text: "UTC" },
    ]);
  });
});

describe("a restart", () => {
  it("lets a goal's agent go on and a check run again, without asking", async () => {
    const asked: AgentRequest[] = [];
    let hang = true;
    const ran: string[] = [];
    const h = await harness("const r = await agent({ prompt: 'build', output: { ok: 'boolean' }, check: { e2e: () => run`e2e` } }); return r;", {
      agent: async (r) => (asked.push(r), asked.length === 1 ? new Promise(() => {}) : { value: { ok: true }, turns: 1 }),
      command: async (r) => (r.started(), ran.push(r.line), hang ? new Promise(() => {}) : { code: 0, stdout: "", stderr: "" }),
    });
    const one = await h.make();
    void one.start();
    await h.until(() => asked.length === 1, "the agent");
    one.detach();
    const two = await h.make();
    void two.start();
    await h.until(() => ran.length === 1, "the check");
    expect(asked[1]!.keep).toBe(asked[0]!.keep);
    expect(asked[1]!.followUp).toMatch(/Swan stopped while you were working/);
    two.detach();
    hang = false;
    const three = await h.make();
    await three.start();
    expect(three.summary.status, three.summary.statusDetail).toBe("done");
    expect(three.summary.result).toEqual({ ok: true });
    expect(ran).toEqual(["e2e", "e2e"]);
  });

  it("still asks before repeating any other command", async () => {
    const h = await harness("await run`git push`;", { command: async (r) => (r.started(), new Promise(() => {})) });
    const one = await h.make();
    void one.start();
    await h.until(() => one.working, "the command");
    await new Promise((r) => setTimeout(r, 30));
    one.detach();
    const two = await h.make();
    void two.start();
    await h.until(() => two.summary.status === "paused", "it to pause");
    expect(two.summary.need).toMatchObject({ kind: "paused" });
    two.stop();
  });
});

describe("comments", () => {
  it("reach the agent at work; when it ended first, the next step reads them", async () => {
    const asked: AgentRequest[] = [];
    const steered: string[] = [];
    let end!: () => void;
    const h = await harness("await agent({ prompt: 'a', output: { ok: 'boolean' } }); await agent({ prompt: 'b', output: { ok: 'boolean' } });", {
      agent: async (r) => {
        asked.push(r);
        if (asked.length > 1) return { value: { ok: true }, turns: 1 };
        r.reachable((t) => (steered.push(t), true));
        await new Promise<void>((res) => (end = res));
        return { value: { ok: true }, turns: 1, unread: ["too late"] };
      },
    });
    const run = await h.make();
    const done = run.start();
    await h.until(() => asked.length === 1, "the first agent");
    await run.comment("use the new API");
    await run.comment("too late");
    expect(steered).toEqual(["use the new API", "too late"]);
    end();
    await done;
    expect(asked[1]!.notes).toEqual(["too late"]);
    expect(await h.files.loadComments()).toEqual([]);
  });

  it("wake a sleeping run that reads them", async () => {
    const h = await harness("for (;;) { const c = await comments(); if (c.length) return c[0].text; await sleep('4h'); }");
    const run = await h.make();
    const done = run.start();
    await h.until(() => run.summary.status === "sleeping", "it to sleep");
    await run.comment("Rename it");
    await done;
    expect(run.summary.result).toBe("Rename it");
  });
});

describe("a comment made while a run is busy", () => {
  it("ends its next sleep, once, and never an until()", async () => {
    const ran: string[] = [];
    let go!: () => void;
    const command = async (r: { line: string; started: () => void }) => (r.started(), ran.push(r.line), ran.length === 1 ? await new Promise<void>((res) => (go = res)) : undefined, { code: 0, stdout: "", stderr: "" });
    // It never reads the comment: it must not spin.
    const h = await harness("for (;;) { await run`check`; await sleep('4h'); if (false) await comments(); }", { command });
    const run = await h.make();
    void run.start();
    await h.until(() => ran.length === 1, "the command");
    await run.comment("look again");
    go();
    await h.until(() => ran.length === 2 && run.summary.status === "sleeping", "one more round");
    await new Promise((r) => setTimeout(r, 30));
    expect(ran).toHaveLength(2);
    run.stop();
    const u = await harness("await until('2099-01-01T00:00:00Z'); await comments();");
    const waits = await u.make();
    void waits.start();
    await u.until(() => waits.summary.status === "sleeping", "its until()");
    await waits.comment("hello");
    await new Promise((r) => setTimeout(r, 30));
    expect(waits.summary.status).toBe("sleeping");
    waits.stop();
  });
});

describe("a goal", () => {
  it("works through the stages its agent set, with the playbook's around them", async () => {
    const body = `await stage("Plan", { title: "Show refunds" });
const p = await agent({ prompt: "plan", output: { text: "string" } });
await ask("Approve the plan", { detail: p.text, options: ["Approve", "Send back"] });
const did = [];
let s;
while ((s = await nextStage())) { await agent({ prompt: "do " + s, output: { ok: "boolean" } }); did.push(s); }
await stage("Review");
await stage("MR", { link: "https://gitlab.example.com/a/b/-/merge_requests/538" });
await waiting("Ines to approve");
return did;`;
    const o = await runCase(await pbOf(body), {
      name: "x",
      inputs: { ticket: "PROJ-1" },
      fakes: [{ agent: "plan", output: { text: "the plan" }, stages: ["API", "Dashboard"] }, { ask: "Approve the plan", option: "Approve" }, { agent: "do API", output: { ok: true }, stages: ["Dashboard", "Docs"] }, { agent: "do *", output: { ok: true }, repeat: true }],
      expect: { status: "done", stages: ["Plan: done", "API: done", "Dashboard: done", "Docs: done", "Review: done", "MR: done"] },
    });
    expect(o.failures).toEqual([]);
    expect(o.result).toEqual(["API", "Dashboard", "Docs"]);
  });

  it("is refused in a playbook that isn't one", async () => {
    expect((await runCase(await pbOf("await stage('x');", `{ name: "t" }`), { name: "x" })).detail).toMatch(/for goals/);
  });

  it("works as the README shows it", async () => {
    const readme = await fs.readFile(path.resolve(import.meta.dirname, "../../../../README.md"), "utf8");
    const mr = (o: object) => ({ state: "opened", iid: 9, target_branch: "main", author: { username: "me" }, ...o });
    const thread = (id: number, username: string, o: object = {}) => ({ notes: [{ id, author: { username, name: username === "ines" ? "Ines" : username }, system: false, resolved: false, ...o }] });
    const news: string[][] = [];
    const src = /```ts\n(export const meta = \{\n  name: "ticket-to-mr"[\s\S]*?)```/.exec(readme)![1]!;
    // The same text is in the examples, which the agents' playbooks tool shows.
    expect(await fs.readFile(path.resolve(import.meta.dirname, "../../../../examples/playbooks/ticket-to-mr.ts"), "utf8")).toContain(src);
    const o = await runCase(await parsePlaybook(src), {
      name: "x",
      inputs: { ticket: "PROJ-1" },
      fakes: [
        { run: "jira *", json: { fields: { summary: "Show refunds" } } },
        { agent: "Plan this*", output: { text: "v1" }, stages: ["API", "Dashboard"] },
        { ask: "Approve the plan", option: "Send back", comment: "keep the field" },
        { agent: "Plan this*", output: { text: "v2" } },
        { ask: "Approve the plan", option: "Approve plan" },
        { agent: "Do this stage*", output: { summary: "ok" }, repeat: true },
        { run: "flock *", code: 1 },
        { run: "flock *", repeat: true },
        { run: "./gradlew *", repeat: true },
        { agent: "Push the branch*", output: { url: "https://gitlab.example.com/a/b/-/merge_requests/9" } },
        { run: "glab mr view *", json: mr({ head_pipeline: { id: 5, status: "failed" } }) },
        { run: "glab api *", json: [thread(1, "ines"), thread(2, "me"), thread(3, "bot", { system: true }), thread(4, "ines", { resolved: true })] },
        { agent: "Handle what is new*", fn: (r) => (news.push((r as { sees: { news: string[] } }).sees.news), { summary: "ok" }) },
        // Nothing new: the same comment and the same failed pipeline.
        { run: "glab mr view *", json: mr({ head_pipeline: { id: 5, status: "failed" } }) },
        { run: "glab api *", json: [thread(1, "ines")] },
        { run: "glab mr view *", json: mr({ has_conflicts: true, sha: "abc" }) },
        { run: "glab api *", json: [thread(1, "me")] },
        { agent: "Handle what is new*", fn: (r) => (news.push((r as { sees: { news: string[] } }).sees.news), { summary: "ok" }) },
        { run: "glab mr view *", json: { state: "merged" } },
      ],
      expect: { status: "done", result: "merged", stages: ["Plan: done", "API: done", "Dashboard: done", "MR: done"], calls: ["ask Approve the plan", "agent Plan*", "agent Do this stage of the plan, and commit it: API", "fix e2e", "agent Do*Dashboard", "run glab api 'projects/:fullpath/merge_requests/9/discussions?per_page=100'"] },
    });
    expect(news).toEqual([["comment 1 by Ines", "pipeline 5 failed"], ["conflicts with main at abc"]]);
    expect(o.failures).toEqual([]);
  });
});
