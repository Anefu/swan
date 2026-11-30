import { describe, expect, it } from "vitest";
import { summarizeTools, type ToolItem } from "./receipts";

const call = (name: string, input: Record<string, unknown>, status: ToolItem["status"] = "done") =>
  ({ kind: "tool_call", id: Math.random().toString(36), ts: "", name, source: "builtin", input, inputPreview: "", status }) as ToolItem;

describe("summarizeTools", () => {
  it("counts by kind, and reads live while one of a kind runs", () => {
    const items = [call("read_file", { path: "a" }), call("read_file", { path: "b" }), call("bash", { command: "ls" }), call("read_file", { path: "c" }, "running")];
    expect(summarizeTools(items)).toBe("Read 3 files, ran 1 command");
    expect(summarizeTools(items, true)).toBe("Reading 3 files, ran 1 command");
  });
});
