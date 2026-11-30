import { describe, expect, it } from "vitest";
import { decisionForKey, describeTool, summarizeTools, type ToolItem } from "./receipts";

const call = (name: string, input: Record<string, unknown>, status: ToolItem["status"] = "done") =>
  ({ kind: "tool_call", id: Math.random().toString(36), ts: "", name, source: "builtin", input, inputPreview: "", status }) as ToolItem;

describe("summarizeTools", () => {
  it("counts by kind, and counts what is still running at the end when live", () => {
    const items = [call("read_file", { path: "a" }), call("read_file", { path: "b" }), call("bash", { command: "ls" }), call("read_file", { path: "c" }, "running")];
    expect(summarizeTools(items)).toBe("Read 3 files, ran 1 command");
    expect(summarizeTools(items, true)).toBe("Read 3 files, ran 1 command, 1 still running");
  });

  it("reads like the commands it ran", () => {
    const cmds = [call("bash", { command: "a" }), call("bash", { command: "b" }), call("bash", { command: "c" }, "running")];
    expect(summarizeTools(cmds, true)).toBe("Ran 3 commands, 1 still running");
    const mixed = [
      ...[1, 2, 3, 4].map((n) => call("read_file", { path: `f${n}` })),
      call("edit_file", { path: "a", old_string: "x", new_string: "y" }),
      call("edit_file", { path: "b", old_string: "x", new_string: "y" }, "running"),
    ];
    expect(summarizeTools(mixed, true)).toBe("Read 4 files, edited 2 files, 1 still running");
    expect(summarizeTools(cmds.map((c) => ({ ...c, status: "done" as const })), true)).toBe("Ran 3 commands");
  });
});

describe("a command's label", () => {
  it("is its description when it has one, and the command otherwise", () => {
    const described = { ...call("bash", { command: "pnpm i && pnpm test", description: "Install and test" }), description: "Install and test" };
    expect(describeTool(described)).toMatchObject({ verb: "Ran", target: "pnpm i && pnpm test", label: "Install and test" });
    expect(describeTool(call("bash", { command: "ls -la" }))).toMatchObject({ verb: "Ran", target: "ls -la" });
    expect(describeTool(call("bash", { command: "ls -la" })).label).toBeUndefined();
    // A call a script made with swan-tool keeps its usual line.
    expect(describeTool({ ...described, via: "tu_outer" }).label).toBeUndefined();
    // Other tools are unchanged.
    expect(describeTool(call("read_file", { path: "/workspace/a/b.ts" }))).toMatchObject({ verb: "Read", target: "a/b.ts" });
    expect(describeTool(call("read_file", { path: "x" })).label).toBeUndefined();
  });
});

describe("decision keys", () => {
  it("are the same on every card, with no key for always", () => {
    expect(decisionForKey("a", false)).toBe("allow");
    expect(decisionForKey("A", true)).toBe("allow_session");
    expect(decisionForKey("d", false)).toBe("deny");
    expect(decisionForKey("D", true)).toBeNull();
    expect(decisionForKey("x", false)).toBeNull();
  });
});
