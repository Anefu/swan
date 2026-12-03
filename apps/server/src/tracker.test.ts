import { promises as fs } from "node:fs";
import path from "node:path";
import type { RunSummary } from "@ph/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { paths } from "./settings.js";
import { goalFollower, TrackerStore } from "./tracker.js";

const url = "https://gitlab.example.com/g/p/-/merge_requests/42";
const goal = (o: Partial<RunSummary> = {}) => ({ id: "run_1", personaId: "p", status: "running", key: "PROJ-7", goal: { title: "Retry payouts", link: { label: "!42", url }, stages: [], slot: 0 }, ...o }) as RunSummary;

describe("goals in the tracker", () => {
  beforeEach(() => fs.rm(path.join(paths.home, "tracker"), { recursive: true, force: true }));

  it("records a goal's merge request with its ticket, and how it ended", async () => {
    const t = new TrackerStore();
    const follow = goalFollower(t);
    follow(goal({ goal: { title: "Retry payouts", stages: [], slot: 0 } }));
    follow(goal());
    await vi.waitFor(async () => expect(await t.list("p")).toMatchObject([{ url, title: "PROJ-7 Retry payouts", kind: "mr", status: "in_progress", runId: "run_1" }]));
    follow(goal({ status: "sleeping", waitingOn: { what: "Ines", since: "x" } }));
    await vi.waitFor(async () => expect((await t.list("p"))[0]!.status).toBe("waiting"));
    follow(goal({ status: "done" }));
    await vi.waitFor(async () => expect((await t.list("p"))[0]).toMatchObject({ status: "done", history: [{ status: "in_progress" }, { status: "waiting" }, { status: "done" }] }));
    expect((await new TrackerStore().list("p")).length).toBe(1); // on disk
  });

  it("leaves what you made of an ended one, also after a restart", async () => {
    const t = new TrackerStore();
    goalFollower(t)(goal({ status: "stopped" }));
    await vi.waitFor(async () => expect((await t.list("p"))[0]?.status).toBe("dropped"));
    await t.track("p", { url, status: "done" }, "user");
    goalFollower(t)(goal({ status: "stopped" }));
    await new Promise((r) => setTimeout(r, 30));
    expect((await t.list("p"))[0]!.status).toBe("done");
  });
});
