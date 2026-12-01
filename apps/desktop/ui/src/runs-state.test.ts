import type { RunSummary } from "@ph/shared";
import { describe, expect, it } from "vitest";
import { fmtDuration, newerRun } from "./util";

const run = (status: RunSummary["status"], updatedAt: string) => ({ id: "r1", status, updatedAt, startedAt: "2026-12-01T10:00:00.000Z" }) as unknown as RunSummary;

describe("newerRun", () => {
  it("keeps a live update that is newer than a late reply to the start request", () => {
    const live = run("running", "2026-12-01T10:00:01.500Z");
    const reply = run("queued", "2026-12-01T10:00:01.000Z");
    expect(newerRun(live, reply).status).toBe("running");
  });

  it("takes the incoming copy when it is newer, the same age, or the first", () => {
    expect(newerRun(run("queued", "2026-12-01T10:00:01Z"), run("running", "2026-12-01T10:00:02Z")).status).toBe("running");
    expect(newerRun(run("queued", "2026-12-01T10:00:01Z"), run("running", "2026-12-01T10:00:01Z")).status).toBe("running");
    expect(newerRun(undefined, run("queued", "2026-12-01T10:00:01Z")).status).toBe("queued");
  });
});

describe("fmtDuration", () => {
  it("never shows a negative duration", () => {
    expect(fmtDuration(-21_968)).toBe("0ms");
    expect(fmtDuration(1_500)).toBe("1.5s");
  });
});
