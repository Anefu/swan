import type { PendingApproval, RunSummary, SessionSummary } from "@ph/shared";
import { describe, expect, it } from "vitest";
import { DEFAULT_NOTIFY, NotifyState, badgeText, canAllowFromNotification, parseNotifySettings, shouldNotify } from "./notify.js";

const approval = (over: Partial<PendingApproval> = {}): PendingApproval => ({
  sessionId: "s1",
  personaId: "ops",
  toolUseId: "t1",
  name: "bash",
  inputPreview: "kubectl -n payments set env deploy/worker POOL=10",
  rule: "ask: bash",
  since: "2026-11-30T10:00:00Z",
  ...over,
});

const session = (status: SessionSummary["status"], over: Partial<SessionSummary> = {}) =>
  ({ id: "s1", personaId: "ops", title: "Raise the pool size", status, ...over }) as SessionSummary;

describe("notification policy", () => {
  it("defaults to notifying only while Swan is in the background", () => {
    expect(shouldNotify(DEFAULT_NOTIFY, "needs-you", false)).toBe(true);
    expect(shouldNotify(DEFAULT_NOTIFY, "needs-you", true)).toBe(false);
    expect(shouldNotify({ ...DEFAULT_NOTIFY, when: "always" }, "finished", true)).toBe(true);
    expect(shouldNotify({ ...DEFAULT_NOTIFY, when: "off" }, "needs-you", false)).toBe(false);
  });

  it("follows the toggle for each kind; failed goes with finished", () => {
    const s = { ...DEFAULT_NOTIFY, when: "always" as const, finished: false, suggestions: false };
    expect(shouldNotify(s, "finished", false)).toBe(false);
    expect(shouldNotify(s, "failed", false)).toBe(false);
    expect(shouldNotify(s, "suggestion", false)).toBe(false);
    expect(shouldNotify({ ...s, needsYou: false }, "needs-you", false)).toBe(false);
  });

  it("puts a count on the Dock only when on and something waits", () => {
    expect(badgeText(DEFAULT_NOTIFY, 3)).toBe("3");
    expect(badgeText(DEFAULT_NOTIFY, 0)).toBe("");
    expect(badgeText({ ...DEFAULT_NOTIFY, badge: false }, 3)).toBe("");
  });

  it("reads settings defensively", () => {
    expect(parseNotifySettings(null)).toEqual(DEFAULT_NOTIFY);
    expect(parseNotifySettings({ when: "sometimes", sound: true, badge: "yes" })).toEqual({ ...DEFAULT_NOTIFY, sound: true });
  });

  it("offers Allow only where the notification shows the whole request and Allow means once", () => {
    expect(canAllowFromNotification(approval())).toBe(true);
    expect(canAllowFromNotification(approval({ name: "network_access", inputPreview: "registry.npmjs.org" }))).toBe(true);
    expect(canAllowFromNotification(approval({ name: "ask_user", inputPreview: "Which configmap?" }))).toBe(false);
    expect(canAllowFromNotification(approval({ name: "credential_use", inputPreview: "GET /repos with GITHUB" }))).toBe(false);
    expect(canAllowFromNotification(approval({ inputPreview: "rm -rf build && …" }))).toBe(false);
    expect(canAllowFromNotification(approval({ inputPreview: "x".repeat(121) }))).toBe(false);
    expect(canAllowFromNotification(approval({ inputPreview: "a\nb" }))).toBe(false);
  });
});

describe("events to notifications", () => {
  it("announces a call that starts waiting, not one that was waiting on connect", () => {
    const st = new NotifyState();
    st.personasUpdated([{ id: "ops", name: "Payments ops" }]);
    st.reset([approval({ toolUseId: "old" })]);
    expect(st.approvalsUpdated([approval({ toolUseId: "old" })])).toEqual([]);
    const notes = st.approvalsUpdated([approval({ toolUseId: "old" }), approval()]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ kind: "needs-you", title: "Payments ops needs you", body: "Run kubectl -n payments set env deploy/worker POOL=10?", sessionId: "s1" });
    expect(st.approvalsUpdated([approval()])).toEqual([]); // still waiting: once only
  });

  it("does not announce what waits on a first update without a seed", () => {
    const st = new NotifyState();
    st.reset(null);
    expect(st.approvalsUpdated([approval()])).toEqual([]);
    expect(st.approvalsUpdated([approval(), approval({ toolUseId: "t2" })])).toHaveLength(1);
  });

  it("announces a conversation that stops working: finished, or failed; not one you stopped", () => {
    const st = new NotifyState();
    st.reset([]);
    expect(st.sessionUpdated(session("idle"))).toEqual([]); // first sight: nothing changed
    st.sessionUpdated(session("starting"));
    expect(st.sessionUpdated(session("idle"))).toEqual([]); // the sandbox is ready: no turn ended
    st.sessionUpdated(session("starting"));
    expect(st.sessionUpdated(session("error"))[0]).toMatchObject({ kind: "failed" }); // the sandbox could not start
    st.sessionUpdated(session("running"));
    expect(st.sessionUpdated(session("awaiting_approval"))).toEqual([]);
    expect(st.sessionUpdated(session("idle"))).toEqual([{ kind: "finished", title: "Swan finished", body: "Raise the pool size", sessionId: "s1" }]);
    st.sessionUpdated(session("running"));
    expect(st.sessionUpdated(session("error", { statusDetail: "model timed out" }))[0]).toMatchObject({ kind: "failed", body: "model timed out" });
    st.sessionUpdated(session("running"));
    expect(st.sessionUpdated(session("stopped"))).toEqual([]);
  });
});

describe("playbook notifications", () => {
  it("announce each new suggestion under Playbook suggestions, and open the run", () => {
    const st = new NotifyState();
    st.personasUpdated([{ id: "ops", name: "Payments ops" }]);
    const card = { id: "sg1", runId: "run_1", personaId: "ops", playbook: "ticket-shepherd", key: "k", kind: "close", title: "Close PROJ-1432?", actions: [], createdAt: "" };
    const notes = st.suggestionsUpdated([card], [card]);
    expect(notes).toEqual([{ kind: "suggestion", title: "Payments ops suggests", body: "Close PROJ-1432?", sessionId: "run_1" }]);
    st.approvalsUpdated([approval()]);
    expect(st.waitingCount).toBe(2); // on the Dock icon, with decisions
    expect(st.suggestionsUpdated([], undefined)).toEqual([]); // answered
    expect(st.waitingCount).toBe(1);
    st.reset([], 3); // open before Swan connected: counted, not announced
    expect(st.waitingCount).toBe(3);
    expect(shouldNotify({ ...DEFAULT_NOTIFY, suggestions: false }, notes[0]!.kind, false)).toBe(false);
  });

  it("tell a run's messages and its end as finished or failed, and not its session's status", () => {
    const st = new NotifyState();
    st.personasUpdated([{ id: "ops", name: "Deployer" }]);
    expect(st.runNotified({ runId: "run_1", personaId: "ops", playbook: "deploy-snapshot", text: "1.4.2-SNAPSHOT is healthy" })[0]).toMatchObject({ kind: "finished", title: "Deployer · deploy-snapshot", body: "1.4.2-SNAPSHOT is healthy" });
    expect(st.runNotified({ runId: "run_1", personaId: "ops", playbook: "deploy-snapshot", text: "failed: CI", failed: true })[0]!.kind).toBe("failed");
    st.sessionUpdated(session("running", { runId: "run_1" }));
    expect(st.sessionUpdated(session("idle", { runId: "run_1" }))).toEqual([]);
  });

  it("name the goal, also for its approvals and its end, and count a pause as needing you", () => {
    const st = new NotifyState();
    st.reset([], 0, []);
    const goal = { id: "run_1", sessionId: "s_1", personaId: "ops", playbook: "ticket-to-mr", status: "paused", goal: { title: "Show refunds", stages: [], slot: 0 } };
    expect(st.runUpdated({ ...goal, need: { id: "paused", kind: "paused", what: "401 Unauthorized", since: "" } } as unknown as RunSummary)).toMatchObject([{ kind: "needs-you", title: "Show refunds", body: "Paused: 401 Unauthorized" }]);
    expect(st.approvalsUpdated([{ sessionId: "s_1", personaId: "ops", toolUseId: "t", name: "bash", inputPreview: "git push", rule: "ask", since: "" }])).toMatchObject([{ title: "Show refunds", body: "Run git push?" }]);
    expect(st.runNotified({ runId: "run_1", personaId: "ops", playbook: "ticket-to-mr", title: "Show refunds", text: "merged" })[0]).toMatchObject({ kind: "finished", title: "Show refunds", body: "merged" });
  });

  it("announces a run's question once, counts it until it is answered, and leaves approvals to their cards", () => {
    const st = new NotifyState();
    const run = (need?: Partial<NonNullable<RunSummary["need"]>>) => ({ id: "run_1", personaId: "ops", playbook: "ticket-to-mr", status: "waiting", goal: { title: "Show refunds", stages: [], slot: 0 }, ...(need ? { need: { id: "n1", kind: "ask", what: "Approve the plan", since: "", ...need } } : {}) }) as unknown as RunSummary;
    st.reset([], 0, []);
    expect(st.runUpdated(run({}))).toMatchObject([{ kind: "needs-you", title: "Show refunds", body: "Approve the plan", sessionId: "run_1" }]);
    expect(st.runUpdated(run({}))).toEqual([]);
    expect(st.waitingCount).toBe(1);
    expect(st.runUpdated(run({ id: "t1", kind: "approval", what: "helm diff" }))).toEqual([]);
    expect(st.waitingCount).toBe(0);
    expect(st.runUpdated(run({ id: "n2", kind: "stuck", what: "e2e still failing after 5 tries" }))[0]!.body).toBe("Stuck: e2e still failing after 5 tries");
    st.runUpdated(run());
    expect(st.waitingCount).toBe(0);
    st.reset([], 0, [run({})]); // reconnected: known, not new
    expect([st.waitingCount, st.runUpdated(run({}))]).toEqual([1, []]);
  });
});
