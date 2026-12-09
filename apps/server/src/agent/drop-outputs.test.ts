import { describe, expect, it } from "vitest";
import { DROP_BATCH_CHARS, DROP_OUTPUTS, applyDrops, pendingDrops } from "./drop-outputs.js";
import type { MessageParam } from "./providers.js";

const read = (id: string, size: number): MessageParam[] => [
  { role: "assistant", content: [{ type: "tool_use", id, name: "bash", input: {} }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "x".repeat(size) }] },
];
const drop = (ids: string[]): MessageParam => ({ role: "assistant", content: [{ type: "tool_use", id: `d_${ids.join("")}`, name: DROP_OUTPUTS, input: { ids, keep: "kept line" } }] });

describe("drop_outputs", () => {
  it("waits for a batch before changing earlier messages", () => {
    const m = [...read("a", 30_000), drop(["a"])];
    expect(applyDrops(m)).toBe(0);
    expect(pendingDrops(m).get("a")).toEqual({ keep: "kept line", size: 30_000 });
    m.push(...read("b", DROP_BATCH_CHARS), drop(["b"]));
    expect(applyDrops(m)).toBeGreaterThan(DROP_BATCH_CHARS);
    expect(pendingDrops(m).size).toBe(0); // done once: the notes are not dropped again
    expect(applyDrops(m, { full: true })).toBe(0);
  });

  it("drops what is marked at once when the context is full", () => {
    const m = [...read("a", 5_000), ...read("c", 5_000), drop(["a", "nope"])];
    expect(applyDrops(m, { full: true })).toBeGreaterThan(4_000);
    const blocks = m.flatMap((x) => (typeof x.content === "string" ? [] : (x.content ?? [])));
    const results = blocks.filter((b) => b.type === "tool_result") as { tool_use_id: string; content: string }[];
    expect(results.find((b) => b.tool_use_id === "a")!.content).toMatch(/^\[Output dropped by the agent \(5000 characters\)\. What mattered: kept line\nhistory_read a gets it back\.\]$/);
    expect(results.find((b) => b.tool_use_id === "c")!.content).toHaveLength(5_000);
  });
});
