import type { RunSummary } from "@ph/shared";
import { describe, expect, it } from "vitest";
import { goalLine, groupGoals, matchesGoal } from "./goals";
import { stepOutput, stepsByStage } from "./goals";
import { versionGap } from "./util";

const now = Date.parse("2026-12-02T12:00:00Z");
const ago = (min: number) => new Date(now - min * 60_000).toISOString();
const run = (id: string, o: Partial<RunSummary> = {}): RunSummary =>
  ({ id, kind: "playbook", playbook: "ticket-to-mr", inputs: {}, personaId: "p", status: "running", origin: { kind: "hand", label: "you" }, startedAt: ago(60), updatedAt: ago(1), goal: { title: id, stages: [], slot: 0 }, ...o }) as RunSummary;
const need = (min: number, o: Partial<NonNullable<RunSummary["need"]>> = {}) => ({ id: "n", kind: "ask" as const, what: "Go?", since: ago(min), ...o });

describe("goals in the pane on the left", () => {
  it("puts what waits for you first, the longest wait on top, with other playbooks' questions", () => {
    const g = groupGoals(
      [run("a", { need: need(3), status: "waiting" }), run("b", { need: need(42), status: "waiting" }), run("plain", { goal: undefined, need: need(10), status: "waiting" }), run("quiet", { goal: undefined }), run("c"), run("d", { waitingOn: { what: "Ines", since: ago(5) }, status: "sleeping" }), run("turn", { kind: "turn", goal: undefined })],
      now,
    );
    expect(g.you.map((r) => r.id)).toEqual(["b", "plain", "a"]);
    expect(g.working.map((r) => r.id)).toEqual(["c"]);
    expect(g.others.map((r) => r.id)).toEqual(["d"]);
  });

  it("keeps goals you paused apart, unless they need you", () => {
    const g = groupGoals(
      [run("a", { status: "paused", updatedAt: ago(9) }), run("b", { status: "paused", updatedAt: ago(2), waitingOn: { what: "Ines", since: ago(5) } }), run("error", { status: "paused", need: need(3, { kind: "paused" }) }), run("plain", { goal: undefined, status: "paused" }), run("c")],
      now,
    );
    expect(g.hold.map((r) => r.id)).toEqual(["b", "a"]);
    expect([g.you, g.working, g.others].map((l) => l.map((r) => r.id))).toEqual([["error"], ["c"], []]);
  });

  it("keeps this week's failures apart from what is over", () => {
    const g = groupGoals([run("old", { status: "done", endedAt: ago(60 * 24 * 8) }), run("x", { status: "done", endedAt: ago(60) }), run("y", { status: "stopped", endedAt: ago(5) }), run("bad", { status: "failed", endedAt: ago(9), inputs: { ticket: "z" } })], now);
    expect(g.finished.map((r) => r.id)).toEqual(["y", "x", "old"]);
    expect(g.failed.map((r) => r.id)).toEqual(["bad"]);
    const again = groupGoals([run("bad", { status: "failed", endedAt: ago(9) }), run("again", { startedAt: ago(5) })], now);
    expect([again.failed.length, again.working.map((r) => r.id)]).toEqual([0, ["again"]]);
  });

  it("says in a line what each is doing", () => {
    const c = (iso: string) => iso.slice(11, 16);
    const list = (status: "failed" | "running") => ({ try: 3, tries: 5, list: [{ name: "Unit tests", status: "passed" as const, failures: 0 }, { name: "e2e", status, failures: 2 }] });
    expect(goalLine(run("a", { checks: list("failed") }), c)).toBe("Fixing e2e, try 3 of 5");
    expect(goalLine(run("a", { checks: list("running") }), c)).toBe("Checking e2e");
    expect(goalLine(run("a", { need: need(1, { kind: "approval", tool: "bash", what: "helm diff" }) }), c)).toBe("Run helm diff?");
    expect(goalLine(run("a", { status: "sleeping", waitingOn: { what: "!5 waiting for Ines", since: ago(1) }, wakeAt: ago(-60) }), c)).toBe("!5 waiting for Ines");
    expect(goalLine(run("a", { status: "paused" }), c)).toBe("Paused by you");
    expect(goalLine(run("a", { status: "failed", statusDetail: "push\n\n… [412 characters truncated] …\n\nrejected" }), c)).toBe("push\n…\nrejected");
  });

  it("finds a goal by its name, its ticket and what it was started with", () => {
    const r = run("Retry payouts", { key: "PROJ-7", inputs: { ticket: "https://jira.example.com/browse/PROJ-7" } });
    expect(["", "payout", "proj-7", "jira.example"].map((q) => matchesGoal(r, q))).toEqual([true, true, true, true]);
    expect(matchesGoal(r, "ledger")).toBe(false);
  });
});

describe("versions of the app and the server", () => {
  it("say which one is behind", () => {
    expect(versionGap("0.7.1", "0.7.1")).toBeNull();
    expect(versionGap("0.7.1", "0.7.0")).toBe("server");
    expect(versionGap("0.10.0", "0.9.9")).toBe("server");
    expect(versionGap("0.7.1", "0.8.0")).toBe("app");
    expect(versionGap("0.7.1", "older")).toBe("server");
    expect(versionGap("dev", "0.7.0")).toBeNull();
    expect(versionGap(null, null)).toBeNull();
  });
});

describe("steps by stage", () => {
  const step = (kind: string, label: string) => ({ id: label, kind, label, status: "done", at: "t" }) as never;
  it("puts each step under the stage it was done in", () => {
    const its = [
      { n: 0, startedAt: "t", summary: "", steps: [step("run", "setup"), step("stage", "Fix"), step("agent", "do it"), step("checkpoint", "saved")] },
      { n: 1, startedAt: "t", summary: "", steps: [step("stage", "Review"), step("run", "glab mr create"), step("stage", "Fix"), step("agent", "again")] },
    ];
    const by = stepsByStage(["Branch", "Fix", "Review"], its as never);
    expect([...by].map(([k, v]) => [k, v.map((s) => s.label)])).toEqual([
      ["Branch", ["setup"]],
      ["Fix", ["do it", "again"]],
      ["Review", ["glab mr create"]],
    ]);
  });
  it("shows an answer as text or indented JSON", () => {
    expect(stepOutput('"done"')).toBe("done");
    expect(stepOutput('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(stepOutput('{"text":"found it"}')).toBe("found it");
    expect(stepOutput("plain")).toBe("plain");
  });
});
