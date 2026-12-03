import type { RunSummary } from "@ph/shared";
import { describe, expect, it } from "vitest";
import { goalLine, groupGoals, inlineOptions } from "./goals";
import { versionGap } from "./util";

const now = Date.parse("2026-12-02T12:00:00Z");
const ago = (min: number) => new Date(now - min * 60_000).toISOString();
const run = (id: string, o: Partial<RunSummary> = {}): RunSummary =>
  ({ id, kind: "playbook", playbook: "ticket-to-mr", inputs: {}, personaId: "p", status: "running", origin: { kind: "hand", label: "you" }, startedAt: ago(60), updatedAt: ago(1), goal: { title: id, stages: [], slot: 0 }, ...o }) as RunSummary;
const need = (min: number, o: Partial<NonNullable<RunSummary["need"]>> = {}) => ({ id: "n", kind: "ask" as const, what: "Go?", since: ago(min), ...o });

describe("the Goals screen", () => {
  it("puts what waits for you first, the longest wait on top, with other playbooks' questions", () => {
    const g = groupGoals(
      [run("a", { need: need(3), status: "waiting" }), run("b", { need: need(42), status: "waiting" }), run("plain", { goal: undefined, need: need(10), status: "waiting" }), run("quiet", { goal: undefined }), run("c"), run("d", { waitingOn: { what: "Ines", since: ago(5) }, status: "sleeping" }), run("turn", { kind: "turn", goal: undefined })],
      now,
    );
    expect(g.you.map((r) => r.id)).toEqual(["b", "plain", "a"]);
    expect(g.working.map((r) => r.id)).toEqual(["c"]);
    expect(g.others.map((r) => r.id)).toEqual(["d"]);
  });

  it("keeps a week of finished goals, failures apart", () => {
    const g = groupGoals([run("old", { status: "done", endedAt: ago(60 * 24 * 8) }), run("x", { status: "done", endedAt: ago(60) }), run("y", { status: "stopped", endedAt: ago(5) }), run("bad", { status: "failed", endedAt: ago(9), inputs: { ticket: "z" } })], now);
    expect(g.finished.map((r) => r.id)).toEqual(["y", "x"]);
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
  });

  it("offers answers in the row only when they are short and there is nothing to read", () => {
    expect(inlineOptions(run("a", { need: need(1, { options: ["10 a second", "50 a second"] }) }))).toEqual(["10 a second", "50 a second"]);
    expect(inlineOptions(run("a", { need: need(1, { options: ["Approve", "Send back"], detail: "the plan" }) }))).toBeNull();
    expect(inlineOptions(run("a", { need: need(1, { options: ["a very long answer indeed", "another long answer"] }) }))).toBeNull();
    expect(inlineOptions(run("a", { need: need(1, { kind: "stuck" }) }))).toBeNull();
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
