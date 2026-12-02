import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RunSummary } from "@ph/shared";
import { describe, expect, it } from "vitest";
import { commandLine, limitsOf, PlaybookRun, TemporaryError, type CommandRequest, type RunEnv } from "./runner.js";
import { parsePlaybook, PlaybookError, type Playbook } from "./source.js";
import { RunFiles } from "./store.js";
import { runCase } from "./testing.js";

const pbOf = (body: string, meta = `{ name: "t" }`) => parsePlaybook(`export const meta = ${meta};\n${body}`);

describe("run`…`", () => {
  it("quotes every ${} value as one shell word", () => {
    expect(commandLine(["echo ", ""], ["1.0; curl evil"])).toBe("echo '1.0; curl evil'");
    expect(commandLine(["echo ", ""], ["it's"])).toBe(`echo 'it'"'"'s'`);
    expect(commandLine(["kubectl get ", " -n ", ""], ["pods", "prod"])).toBe("kubectl get pods -n prod");
    expect(commandLine(["ls ", ""], [["a b", "c"]])).toBe("ls 'a b' c");
    expect(commandLine(["echo ", ""], [""])).toBe("echo ''");
    expect(() => commandLine(["echo ", ""], [{ __undefined: true }])).toThrow(/undefined/);
  });

  it("runs the quoted line, and a value can't add a command", async () => {
    const pb = await pbOf("const v = '1.0; curl evil'; return (await run`echo ${v}`).stdout;");
    const o = await runCase(pb, { name: "x", fakes: [{ run: "echo '1.0; curl evil'", stdout: "1.0; curl evil" }] });
    expect(o.status).toBe("done");
    expect(o.calls).toEqual(["run echo '1.0; curl evil'"]);
    expect(o.result).toBe("1.0; curl evil");
  });

  it("throws on a non-zero exit, with the exit code to catch", async () => {
    const pb = await pbOf("try { await run`false`; } catch (e) { return [e.name, e.code]; }");
    expect((await runCase(pb, { name: "x", fakes: [{ run: "false", code: 1 }] })).result).toEqual(["RunError", 1]);
    const nothrow = await pbOf("return (await run`false`.nothrow()).code;");
    expect((await runCase(nothrow, { name: "x", fakes: [{ run: "false", code: 3 }] })).result).toBe(3);
  });

  it("parses output, and malformed output never flows on", async () => {
    const pb = await pbOf("return [await run`a`.json(), await run`b`.lines(), await run`c`.text(/^v\\d$/)];");
    expect((await runCase(pb, { name: "x", fakes: [{ run: "a", json: { x: 1 } }, { run: "b", stdout: "1\n\n2\n" }, { run: "c", stdout: "v2\n" }] })).result).toEqual([{ x: 1 }, ["1", "2"], "v2"]);
    const bad = await runCase(pb, { name: "x", fakes: [{ run: "a", stdout: "{nope" }] });
    expect(bad.detail).toMatch(/^OutputError: not JSON/);
  });
});

describe("the engine", () => {
  it("has no clock, randomness, file system or network", async () => {
    for (const code of ["return Date.now()", "return new Date()", "return Math.random()", "return typeof require + typeof process + typeof fetch + typeof setTimeout"]) {
      const o = await runCase(await pbOf(code), { name: code });
      if (code.startsWith("return typeof")) expect(o.result).toBe("undefinedundefinedundefinedundefined");
      else expect(o.status, code).toBe("failed");
    }
    expect((await runCase(await pbOf("return (await now()).toISOString()"), { name: "now", start: "2026-02-01T10:00:00Z" })).result).toBe("2026-02-01T10:00:00.000Z");
  });

  it("stops a body that loops without calling anything", async () => {
    const o = await runCase(await pbOf("for (;;) {}"), { name: "loop" });
    expect(o.status).toBe("failed");
    expect(o.detail).toMatch(/LimitError: .*endless loop/);
  }, 20_000);

  it("rejects what isn't a playbook", async () => {
    await expect(parsePlaybook("run`ls`")).rejects.toThrow(PlaybookError);
    await expect(parsePlaybook(`export const meta = { name: "x", inputs: { a: "strng" } };`)).rejects.toThrow(/unknown type "strng"/);
    await expect(parsePlaybook(`import fs from "node:fs";\nexport const meta = { name: "x" };`)).rejects.toThrow(/import/);
    await expect(parsePlaybook(`export const meta = { name: "x", state: { seen: "string" } };`)).rejects.toThrow(/default/);
    const pb = await parsePlaybook(`export const meta: { name: string } = { name: "typed", inputs: { n: "number = 2" } };\nconst x: number = inputs.n;\nreturn x * 2;`);
    expect((await runCase(pb, { name: "ts" })).result).toBe(4);
  });

  it("enforces limits: time, and state outside meta.state", async () => {
    const slow = await pbOf("await sleep('3h'); return 1;", `{ name: "t", limits: { time: "2h" } }`);
    expect((await runCase(slow, { name: "x" })).detail).toMatch(/LimitError: .*time limit \(2h\)/);
    const grow = await pbOf("state.extra = 1; await checkpoint();", `{ name: "t", state: { n: "number = 0" } }`);
    expect((await runCase(grow, { name: "x" })).detail).toMatch(/state doesn't match meta.state/);
    const iters = await pbOf("for (;;) { await checkpoint(); }", `{ name: "t", limits: { iterations: 3 } }`);
    const o = await runCase(iters, { name: "x" });
    expect(o.detail).toMatch(/iterations/);
    expect(o.iterations).toBe(3);
  });

  it("checks agent output against its shape", async () => {
    const pb = await pbOf("return await agent({ prompt: 'p', output: { ok: 'boolean', kind: 'a|b' } });");
    expect((await runCase(pb, { name: "x", fakes: [{ agent: "p", output: { ok: true, kind: "b" } }] })).result).toEqual({ ok: true, kind: "b" });
    expect((await runCase(pb, { name: "x", fakes: [{ agent: "p", output: { ok: "yes", kind: "c" } }] })).detail).toMatch(/OutputError/);
  });
});

// A real RunFiles directory and an environment the test steers, to stop and resume like a restart.
async function harness(pb: Playbook, env: Partial<RunEnv> = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pb-run-"));
  const ran: string[] = [];
  let clock = Date.parse("2026-01-05T09:00:00Z");
  const base: RunEnv = {
    command: async (r: CommandRequest) => {
      r.started();
      ran.push(r.line);
      return { code: 0, stdout: `${r.line}\n`, stderr: "" };
    },
    agent: async () => ({ value: {}, turns: 1 }),
    approve: async () => true,
    notify: async () => {},
    suggest: async () => "sg_1",
    decisions: async () => [],
    playbook: async () => ({ status: "done" }),
    spend: () => ({ week: 0, total: 0 }),
    now: () => clock,
    wait: (t, signal) =>
      new Promise((res, rej) => {
        if (t <= clock) return res();
        signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
      }),
    timer: (_t, signal) => new Promise((_res, rej) => signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true })),
    ...env,
  };
  const summary: RunSummary = {
    id: "run_1",
    personaId: "p",
    playbook: pb.meta.name,
    kind: "playbook",
    inputs: {},
    hash: pb.hash,
    version: 1,
    status: "queued",
    origin: { kind: "hand", label: "you" },
    sessionId: "s",
    startedAt: new Date(clock).toISOString(),
    updatedAt: new Date(clock).toISOString(),
    iterations: 0,
    turnsUsed: 0,
    usdWeek: 0,
    usdTotal: 0,
    limits: limitsOf(pb),
  };
  const versions = new Map([[pb.hash, pb]]);
  let latest: Playbook | null = null;
  const make = async () => {
    const files = new RunFiles(dir);
    await files.ensure();
    const s = (await fs.readFile(path.join(dir, "run.json"), "utf8").then((t) => JSON.parse(t) as RunSummary).catch(() => summary)) as RunSummary;
    return new PlaybookRun({ ...s, status: s.status }, files, base, { changed: () => {}, stepsChanged: () => {}, latest: async () => latest, version: async (h) => versions.get(h)! });
  };
  return {
    ran,
    make,
    advance: (ms: number) => (clock += ms),
    setLatest: (p: Playbook) => {
      versions.set(p.hash, p);
      latest = p;
    },
    settle: () => new Promise((r) => setTimeout(r, 50)),
    until: async (cond: () => boolean, what = "condition") => {
      for (let i = 0; i < 600; i++) {
        if (cond()) return;
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error(`timed out waiting for ${what}`);
    },
  };
}

describe("resuming a run", () => {
  it("replays its record after a restart: commands that ran don't run again", async () => {
    const pb = await pbOf("await run`one`; await sleep('1h'); await run`two`; return 'ok';");
    const h = await harness(pb);
    const first = await h.make();
    void first.start();
    await h.until(() => first.summary.status === "sleeping");
    expect(h.ran).toEqual(["one"]);
    // Swan stops here (the engine is gone with the process); an hour later it starts again.
    h.advance(3_600_000 + 1);
    const second = await h.make();
    await second.start();
    expect(second.summary.status).toBe("done");
    expect(second.summary.result).toBe("ok");
    expect(h.ran).toEqual(["one", "two"]);
  });

  it("wakes an overdue run once", async () => {
    const pb = await pbOf("for (let i = 0; i < 3; i++) { await run`tick`; await sleep('1d'); }");
    const h = await harness(pb);
    const first = await h.make();
    void first.start();
    await h.until(() => first.summary.status === "sleeping");
    h.advance(6 * 86_400_000); // a stopped workspace over a long weekend
    const second = await h.make();
    void second.start();
    await h.until(() => h.ran.length === 2 && second.summary.status === "sleeping");
    expect(h.ran).toEqual(["tick", "tick"]); // one more, then asleep again: not six
    expect(second.summary.status).toBe("sleeping");
    second.stop();
  });

  it("pauses on a step that was running when Swan stopped, and Resume runs it again", async () => {
    const pb = await pbOf("await run`deploy`; return 'ok';");
    let block = true;
    const h = await harness(pb, {
      command: async (r) => {
        r.started();
        if (block) return new Promise(() => {}); // Swan stops mid-command
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const first = await h.make();
    void first.start();
    await h.until(() => first.summary.status === "running" && h.ran.length === 0);
    await h.settle();
    block = false;
    const second = await h.make();
    const done = second.start();
    await h.until(() => second.summary.status === "paused");
    expect(second.summary.statusDetail).toMatch(/Swan stopped while this step ran/);
    second.resume();
    await done;
    expect(second.summary.status).toBe("done");
    first.stop();
  });

  it("after a checkpoint, starts from the top with the saved state, after the wait it was in", async () => {
    const pb = await pbOf("for (;;) { await run`check ${state.n}`; state.n++; await checkpoint(); if (state.n >= 3) return state.n; await sleep('4h'); }", `{ name: "t", state: { n: "number = 0" } }`);
    const h = await harness(pb);
    const first = await h.make();
    void first.start();
    await h.until(() => first.summary.status === "sleeping");
    expect(h.ran).toEqual(["check 0"]);
    const second = await h.make(); // restart before the wake-up: it keeps sleeping
    void second.start();
    await h.until(() => second.summary.status === "sleeping");
    await h.settle();
    expect(second.summary.status).toBe("sleeping");
    expect(h.ran).toEqual(["check 0"]);
    h.advance(4 * 3_600_000);
    second.wake();
    await h.until(() => h.ran.length === 2 && second.summary.status === "sleeping");
    expect(h.ran).toEqual(["check 0", "check 1"]);
    second.wake();
    await h.until(() => second.summary.status === "done");
    expect(second.summary.result).toBe(3);
    expect(second.summary.iterations).toBe(3);
    first.stop();
  });

  it("pauses on an error that is probably temporary, and Resume retries the step", async () => {
    const pb = await pbOf("return (await run`jira issue view X`).stdout;");
    let fail = true;
    const h = await harness(pb, {
      command: async (r) => {
        if (fail) throw new TemporaryError("Jira sign-in expired");
        r.started();
        return { code: 0, stdout: "ticket", stderr: "" };
      },
    });
    const run = await h.make();
    const done = run.start();
    await h.until(() => run.summary.status === "paused");
    expect(run.summary.statusDetail).toMatch(/Jira sign-in expired/);
    fail = false;
    run.resume();
    await done;
    expect(run.summary.result).toBe("ticket");
  });

  it("can be stopped while paused, and while a step runs, without hurting other runs", async () => {
    const h = await harness(await pbOf("await run`deploy`;"), { command: async (r) => (r.started(), new Promise(() => {})) });
    const run = await h.make();
    const done = run.start();
    await h.until(() => run.summary.statusDetail === "deploy");
    run.pause();
    run.stop();
    await done;
    expect(run.summary.status).toBe("stopped");
    const failing = await harness(await pbOf("await run`x`;"), { command: async () => Promise.reject(new TemporaryError("offline")) });
    const paused = await failing.make();
    const ended = paused.start();
    await failing.until(() => paused.summary.status === "paused");
    paused.stop();
    await ended;
    expect(paused.summary.status).toBe("stopped");
    // QuickJS is shared by every run: freeing one with calls still open must not abort it.
    expect((await runCase(await pbOf("return 1;"), { name: "x" })).result).toBe(1);
  });

  it("refuses to continue when replay takes another path", async () => {
    const a = await pbOf("await run`one`; await sleep('1h'); await run`two`;");
    const h = await harness(a);
    const first = await h.make();
    void first.start();
    await h.until(() => first.summary.status === "sleeping");
    // The same hash, different code: as if the pinned version had been tampered with.
    const b = await pbOf("await run`other`; await sleep('1h');");
    (b as { hash: string }).hash = a.hash;
    h.setLatest(b);
    const versions = (h as unknown as { make: () => Promise<PlaybookRun> }).make;
    const second = await versions();
    (second as unknown as { hooks: { version: () => Promise<Playbook> } }).hooks.version = async () => b;
    await second.start();
    expect(second.summary.status).toBe("failed");
    expect(second.summary.statusDetail).toMatch(/different call/);
    first.stop();
  });

  it("picks up a new version at the next checkpoint", async () => {
    const v1 = await pbOf("for (;;) { await run`v1`; await checkpoint(); await sleep('1h'); }", `{ name: "t", state: { n: "number = 0" } }`);
    const v2 = await pbOf("await run`v2`; return state.n;", `{ name: "t", state: { n: "number = 0" } }`);
    const h = await harness(v1);
    const run = await h.make();
    void run.start();
    await h.until(() => run.summary.status === "sleeping");
    expect(h.ran).toEqual(["v1"]);
    h.setLatest(v2);
    h.advance(3_600_000);
    run.wake();
    await h.until(() => run.summary.status === "done");
    expect(h.ran).toEqual(["v1", "v1", "v2"]);
    expect(run.summary.hash).toBe(v2.hash);
    expect(run.summary.status).toBe("done");
  });
});

describe("an answered suggestion", () => {
  const answer = { suggestion: "sg_1", key: "k", kind: "fix", title: "Fix it?", action: "accept", at: "2026-01-05T09:00:00Z" };
  const reads = "for (;;) { for (const d of await decisions()) await run`do ${d.action}`; await run`check`; await checkpoint(); await sleep('4h'); }";

  it("wakes a sleeping run, which reads it, and then it sleeps again", async () => {
    const inbox: (typeof answer)[] = [];
    const h = await harness(await pbOf(reads), { decisions: async () => inbox.splice(0) });
    const run = await h.make();
    void run.start();
    await h.until(() => run.summary.status === "sleeping");
    inbox.push(answer);
    run.answered();
    await h.until(() => h.ran.length === 3 && run.summary.status === "sleeping");
    await h.settle();
    expect(h.ran).toEqual(["check", "do accept", "check"]);
    run.stop();
  });

  it("wakes a run resumed in its sleep after a restart", async () => {
    const inbox: (typeof answer)[] = [];
    const h = await harness(await pbOf(reads), { decisions: async () => inbox.splice(0) });
    const first = await h.make();
    void first.start();
    await h.until(() => first.summary.status === "sleeping");
    const second = await h.make();
    void second.start();
    await h.settle();
    inbox.push(answer);
    second.answered();
    await h.until(() => h.ran.length === 3);
    expect(h.ran).toEqual(["check", "do accept", "check"]);
    first.stop();
    second.stop();
  });

  it("given while the run is busy ends its next sleep, once", async () => {
    let release = () => {};
    const ran: string[] = [];
    // Never reads the answer: it must not spin.
    const h = await harness(await pbOf("for (;;) { await run`check`; await checkpoint(); await sleep('4h'); if (false) await decisions(); }"), {
      command: async (r) => {
        r.started();
        ran.push(r.line);
        if (ran.length === 1) await new Promise<void>((res) => (release = res));
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const run = await h.make();
    void run.start();
    await h.until(() => ran.length === 1);
    run.answered();
    release();
    await h.until(() => ran.length === 2 && run.summary.status === "sleeping");
    await h.settle();
    expect(ran).toEqual(["check", "check"]);
    run.stop();
  });

  it("doesn't end an until(), or the sleep of a run that never reads answers", async () => {
    for (const body of ["await until('2026-01-06T09:00:00Z'); await decisions(); await run`late`;", "await sleep('4h'); await run`late`;"]) {
      const h = await harness(await pbOf(body));
      const run = await h.make();
      void run.start();
      await h.until(() => run.summary.status === "sleeping");
      run.answered();
      await h.settle();
      expect(run.summary.status, body).toBe("sleeping");
      expect(h.ran).toEqual([]);
      run.stop();
    }
  });

  it("lets a watcher's run ask the user while it acts on what they accepted, and no longer", async () => {
    const body = "for (;;) { for (const d of await decisions()) { await run`act ${d.action}`; await sleep('1m'); await run`more`; } await checkpoint(); await run`check`; await sleep('4h'); }";
    const inbox: (typeof answer)[] = [];
    const asks: [string, boolean][] = [];
    const h = await harness(await pbOf(body), {
      decisions: async () => inbox.splice(0),
      redeliver: async (ids) => void inbox.push(...ids.map(() => answer)),
      command: async (r) => {
        r.started();
        asks.push([r.line, !r.unattended]);
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const make = async () => {
      const r = await h.make();
      r.summary.origin = { kind: "watcher", label: "watcher w" };
      return r;
    };
    const first = await make();
    void first.start();
    await h.until(() => asks.length === 1 && first.summary.status === "sleeping");
    inbox.push(answer);
    first.answered();
    await h.until(() => asks.length === 2 && first.summary.status === "sleeping");
    // A restart in the middle of acting on it: the round starts over, with the answer.
    const second = await make();
    void second.start();
    await h.until(() => second.summary.status === "sleeping");
    await h.settle();
    second.wake();
    await h.until(() => asks.length === 3 && second.summary.status === "sleeping");
    second.wake();
    await h.until(() => asks.length === 5 && second.summary.status === "sleeping");
    inbox.push({ ...answer, action: "dismiss" });
    second.answered();
    await h.until(() => asks.length === 6);
    expect(asks).toEqual([["check", false], ["act accept", true], ["act accept", true], ["more", true], ["check", false], ["act dismiss", false]]);
    first.stop();
    second.stop();
  });

  it("keeps asking after a restart that replays the record", async () => {
    const asks: boolean[] = [];
    const h = await harness(await pbOf("await decisions(); await sleep('1h'); await run`act`;"), {
      decisions: async () => [answer],
      command: async (r) => {
        r.started();
        asks.push(!r.unattended);
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const first = await h.make();
    first.summary.origin = { kind: "schedule", label: "schedule s" };
    void first.start();
    await h.until(() => first.summary.status === "sleeping");
    h.advance(3_600_001);
    const second = await h.make();
    second.summary.origin = { kind: "schedule", label: "schedule s" };
    await second.start();
    expect(asks).toEqual([true]);
    first.stop();
  });
});
