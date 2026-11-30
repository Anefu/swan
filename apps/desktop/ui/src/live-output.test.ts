import { describe, expect, it } from "vitest";
import { LIVE_OUTPUT_MAX } from "@ph/shared";
import { appendLive, dropLive, peekLive, setLive } from "./live-output";

describe("live output in the window", () => {
  it("appends new output and keeps the last part, as the server does", () => {
    appendLive("a", "one\n", 0);
    appendLive("a", "two\n", 0);
    expect(peekLive("a")).toEqual({ text: "one\ntwo\n", dropped: 0 });
    appendLive("a", "x".repeat(LIVE_OUTPUT_MAX), 8);
    expect(peekLive("a")).toEqual({ text: "x".repeat(LIVE_OUTPUT_MAX), dropped: 8 });
    dropLive("a");
    expect(peekLive("a")).toBeNull();
  });

  it("takes a snapshot's tails for a window that opens mid-command, and forgets calls no longer running", () => {
    appendLive("old", "stale", 0);
    setLive({ run: { text: "so far\n", dropped: 3 } }, ["old", "run", "done"]);
    expect(peekLive("run")).toEqual({ text: "so far\n", dropped: 3 });
    expect(peekLive("old")).toBeNull();
    appendLive("run", "more\n", 3);
    expect(peekLive("run")!.text).toBe("so far\nmore\n");
  });
});
