import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { SessionManager, type SessionDeps } from "../agent/session.js";
import { temporary } from "./host.js";

// A run's command goes through the persona's rules on its hidden session; the approval mode only
// decides what would otherwise ask. Deny rules always hold.
function setup(perms: { default?: string; allow?: string[]; ask?: string[]; deny?: string[] } = {}, unattendedAllow: string[] = []) {
  const persona = {
    id: "p",
    folders: [],
    errors: [],
    config: {
      skills: [],
      model: undefined,
      connections: {},
      network: { allow: [] },
      permissions: { default: "ask", allow: [], ask: [], deny: [], ...perms },
      unattended: { allow: unattendedAllow, credentials: {}, maxTurnsPerDay: 30 },
    },
  };
  const ran: string[] = [];
  const presence = { away: false };
  const deps = {
    personas: { get: (id: string) => (id === "p" ? persona : undefined), namedRefs: () => [] },
    settings: { defaultModel: { provider: "fake", id: "m" }, toolOutputLimit: 10_000, bashTimeoutMs: 5_000 },
    proxy: { register: vi.fn(), unregister: vi.fn() },
    connections: new EventEmitter(),
    broadcast: vi.fn(),
    onApprovalsChanged: vi.fn(),
    providers: { releaseSession: vi.fn() },
    runtime: {
      stopSession: vi.fn(async () => {}),
      execShell: vi.fn(async (_c: string, line: string) => {
        ran.push(line);
        return { code: 0, stdout: "ok\n", stderr: "", timedOut: false };
      }),
    },
    diffs: { removeSession: vi.fn(async () => {}) },
    attachments: { removeSession: vi.fn(async () => {}) },
    presence,
  } as unknown as SessionDeps;
  const m = new SessionManager(deps);
  const s = m.create("p", "playbook t", "playbook t") as unknown as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  s.markRun("run_1", "playbook t");
  s.stepReady = async () => {
    s.container = "c";
  };
  return { m, s, ran, presence };
}

const cmd = (s: Record<string, any>, o: Record<string, unknown> = {}) => // eslint-disable-line @typescript-eslint/no-explicit-any
  s.stepCommand({ line: "helm upgrade y", whenAway: "deny", unattended: false, signal: new AbortController().signal, started: () => {}, ...o });
const tick = () => new Promise((r) => setTimeout(r, 10));

describe("a run's commands", () => {
  it("are hidden from the conversation list", () => {
    const { m } = setup();
    expect(m.list("p")).toEqual([]);
  });

  it('run without a card with approval("never"), but deny rules still hold', async () => {
    const { s, ran } = setup({ ask: ["helm *"] });
    expect(await cmd(s, { approval: "never" })).toMatchObject({ code: 0, stdout: "ok\n" });
    expect(ran).toEqual(["helm upgrade y"]);
    const d = setup({ deny: ["helm *"] });
    expect(await cmd(d.s, { approval: "never" })).toMatchObject({ denied: expect.stringMatching(/Denied by the persona/) });
    expect(d.ran).toEqual([]);
  });

  it("ask like an agent's without an approval mode, and follow the unattended rules in a triggered run", async () => {
    const { s, ran } = setup({ ask: ["helm *"] });
    const p = cmd(s);
    await tick();
    const [card] = s.pendingApprovals();
    expect(card).toMatchObject({ name: "bash", inputPreview: "helm upgrade y" });
    s.approve(card.toolUseId, { decision: "allow" });
    expect(await p).toMatchObject({ code: 0 });
    expect(ran).toEqual(["helm upgrade y"]);
    const u = setup({ ask: ["helm *"] });
    expect(await cmd(u.s, { unattended: true })).toMatchObject({ denied: expect.stringMatching(/unattended/) });
    const ok = setup({ ask: ["helm *"] }, ["helm upgrade *"]);
    expect(await cmd(ok.s, { unattended: true })).toMatchObject({ code: 0 });
  });

  it('with "when-present", ask if you are at Swan and otherwise follow whenAway (deny by default)', async () => {
    const { s, presence, ran } = setup({ allow: ["helm *"] });
    presence.away = true;
    expect(await cmd(s, { approval: "when-present" })).toMatchObject({ denied: expect.stringMatching(/whenAway: deny/) });
    expect(await cmd(s, { approval: "when-present", whenAway: "proceed" })).toMatchObject({ code: 0 });
    presence.away = false;
    const p = cmd(s, { approval: "when-present" });
    await tick();
    expect(s.pendingApprovals()).toHaveLength(1);
    // You leave while it waits: whenAway decides.
    s.goneAway();
    expect(await p).toMatchObject({ denied: expect.stringMatching(/left Swan/) });
    expect(ran).toEqual(["helm upgrade y"]);
  });

  it('with "always", wait for you even while you are away, until the timeout', async () => {
    const { s, presence } = setup({ allow: ["helm *"] });
    presence.away = true;
    const p = cmd(s, { approval: "always" });
    await tick();
    s.goneAway();
    await tick();
    expect(s.pendingApprovals()).toHaveLength(1);
    s.approve(s.pendingApprovals()[0].toolUseId, { decision: "allow" });
    expect(await p).toMatchObject({ code: 0 });
    expect(await cmd(s, { approval: "always", approvalTimeoutMs: 20 })).toMatchObject({ denied: "No answer in time." });
  });

  it("in a goal, wait for you instead of being refused when you are away or a watcher started it", async () => {
    for (const how of ["away", "watcher", "when-present"]) {
      const { s, presence, ran } = setup({ ask: ["helm *"] });
      if (how !== "watcher") presence.away = true;
      const p = cmd(s, { goal: true, unattended: how === "watcher", ...(how === "when-present" ? { approval: how } : {}) });
      await tick();
      expect(ran, how).toEqual([]);
      s.goneAway(); // leaving again changes nothing
      const [card] = s.pendingApprovals();
      s.approve(card.toolUseId, { decision: "allow_session" });
      expect(await p, how).toMatchObject({ code: 0 });
      // Its sandbox stops while it sleeps: the permission stays for the rest of the goal.
      await s.stop();
      s.container = "c";
      if (how !== "when-present") expect(await cmd(s, { goal: true, unattended: how === "watcher" }), how).toMatchObject({ code: 0 });
    }
    const ok = setup({ ask: ["helm *"] }, ["helm upgrade *"]);
    ok.presence.away = true;
    expect(await cmd(ok.s, { goal: true })).toMatchObject({ code: 0 }); // what unattended.allow permits goes ahead
    const no = setup({ deny: ["helm *"] });
    expect(await cmd(no.s, { goal: true })).toMatchObject({ denied: expect.stringMatching(/Denied/) });
  });

  it("have half an hour as a check, and say so when they were cut off", async () => {
    const { s } = setup({ allow: ["helm *"] });
    const times: number[] = [];
    s.deps.runtime.execShell = async (_c: string, _l: string, o: { timeoutMs: number }) => (times.push(o.timeoutMs), { code: 124, stdout: "12 tests so far", stderr: "", timedOut: true });
    expect((await cmd(s)).stderr).toMatch(/stopped this command after 5s: it had not finished/);
    expect((await cmd(s, { check: true })).stderr).toMatch(/after 30m: it had not finished/);
    await cmd(s, { goal: true, timeoutMs: 60_000 });
    expect(times).toEqual([5_000, 30 * 60_000, 60_000]);
  });

  it("approve() waits for an answer", async () => {
    const { s } = setup();
    const p = s.stepApprove("Close PROJ-1?", new AbortController().signal);
    await tick();
    const [card] = s.pendingApprovals();
    expect(card).toMatchObject({ name: "approve", inputPreview: "Close PROJ-1?" });
    s.approve(card.toolUseId, { decision: "deny" });
    expect((await p).ok).toBe(false);
  });
});

describe("temporary errors", () => {
  it("are the network, a gateway or an expired sign-in", () => {
    expect(temporary("curl: (6) Could not resolve host: jira.example.com")).toBe("unsent");
    expect(temporary("dial tcp: lookup gitlab.example.com: no such host")).toBe("unsent");
    expect(temporary("Error: 503 Service Unavailable")).toBe("unsure");
    expect(temporary('Get "https://gitlab.example.com/api": read tcp 10.0.0.1: i/o timeout')).toBe("unsure");
    expect(temporary("401: token has expired")).toBe("sign-in");
    expect(temporary("Token is expired. You can either do re-authentication")).toBe("sign-in");
    expect(temporary("error: pathspec 'x' did not match")).toBe(null);
  });
});
