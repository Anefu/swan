import { describe, expect, it, vi } from "vitest";
import type { ChatItem } from "@ph/shared";
import { createReducerStore, pickSnapshot } from "./tracked-store";
import { BLOCKS, hiddenBlocks, reuseItems } from "./transcript";

describe("the store", () => {
  it("is current as soon as dispatch returns, and tells listeners only of changes", () => {
    const s = createReducerStore((n: { v: number }, a: number) => (a ? { v: n.v + a } : n), { v: 1 });
    const fn = vi.fn();
    const off = s.subscribe(fn);
    s.dispatch(2);
    expect(s.get().v).toBe(3);
    s.dispatch(0);
    expect(fn).toHaveBeenCalledTimes(1);
    off();
    s.dispatch(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("redraws a component only for the keys it read", () => {
    const a = { draft: "h", items: [1] };
    const typed = { ...a, draft: "hi" };
    expect(pickSnapshot(a, typed, new Map([["items", a.items]]))).toBe(a);
    expect(pickSnapshot(a, typed, new Map([["draft", "h"]]))).toBe(typed);
    expect(pickSnapshot(a, typed, new Map())).toBe(a);
    // Read for the first time after the kept snapshot was taken: what was read counts, not the snapshot.
    expect(pickSnapshot(a, { ...a }, new Map([["draft", "hi"]]))).not.toBe(a);
  });
});

describe("a transcript sent again", () => {
  const item = (id: string, text: string): ChatItem => ({ kind: "assistant_text", id, ts: "t", text });
  const old = [item("a", "one"), item("b", "two")];

  it("keeps the items that say the same, and the list itself when nothing changed", () => {
    expect(reuseItems(old, structuredClone(old))).toBe(old);
    const next = reuseItems(old, [item("a", "one"), item("b", "two, longer"), item("c", "three")]);
    expect(next[0]).toBe(old[0]);
    expect(next[1]).toEqual(item("b", "two, longer"));
    expect(next).toHaveLength(3);
  });

  it("notices removed items, removed fields and nested changes", () => {
    expect(reuseItems(old, [item("a", "one")])).toHaveLength(1);
    const call = (input: unknown, extra = {}) => ({ kind: "tool_call", id: "c", ts: "t", name: "bash", source: "builtin", input, inputPreview: "", status: "done", ...extra }) as ChatItem;
    const was = [call({ a: [1, 2] }, { output: "x" })];
    expect(reuseItems(was, [call({ a: [1, 3] }, { output: "x" })])[0]).not.toBe(was[0]);
    expect(reuseItems(was, [call({ a: [1, 2] })])[0]).not.toBe(was[0]);
    expect(reuseItems(was, [call({ a: [1, 2] }, { output: "x" })])).toBe(was);
  });

  it("never hides so much that fewer than a page of blocks shows", () => {
    expect(hiddenBlocks(500, 540)).toBe(500);
    expect(hiddenBlocks(500, 100)).toBe(100 - BLOCKS); // rewound
    expect(hiddenBlocks(500, 10)).toBe(0);
  });
});
