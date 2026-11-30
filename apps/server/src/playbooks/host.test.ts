import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { SessionManager, type SessionDeps } from "../agent/session.js";
import { isTemporary } from "./host.js";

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
      permissions: { default: "ask", allow: [], ask: [], deny: [], ...perms },
      unattended: { allow: unattendedAllow, credentials: {}, maxTurnsPerDay: 30 },
    },
  };
  const ran: string[] = [];
  const presence = { away: false };
  const deps = {
    personas: { get: (id: string) => (id === "p" ? persona : undefined) },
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
    expect(isTemporary("curl: (6) Could not resolve host: jira.example.com")).toBe(true);
    expect(isTemporary("Error: 503 Service Unavailable")).toBe(true);
    expect(isTemporary("401: token has expired")).toBe(true);
    expect(isTemporary("error: pathspec 'x' did not match")).toBe(false);
  });
});
