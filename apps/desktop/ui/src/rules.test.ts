import type { PersonaConfigView } from "@ph/shared";
import { describe, expect, it } from "vitest";
import { allowanceRows, keepAllowances } from "./allowances";
import { addRule, commandPrefix, fromRows, presetOf, removeRule, setRuleMode, suggestRules, toRows } from "./rules";
import { toYaml } from "./yaml";

const perms = { default: "ask" as const, allow: ["read_file", "git status *"], ask: ["kubectl set env *", "mcp__github__create_*"], deny: ["git push *", "*rm -rf*"] };

describe("rule rows", () => {
  it("round-trips the persona's lists unchanged", () => {
    const rows = toRows(perms);
    expect(rows.map((r) => r.mode)).toEqual(["allow", "allow", "ask", "ask", "deny", "deny"]);
    expect(fromRows(rows)).toEqual({ allow: perms.allow, ask: perms.ask, deny: perms.deny });
    // The YAML written from them is the same as from the original lists.
    expect(toYaml({ permissions: { default: perms.default, ...fromRows(rows) } })).toBe(toYaml({ permissions: perms }));
  });

  it("moves a rule between lists without duplicating it", () => {
    const moved = setRuleMode(perms, "kubectl set env *", "ask", "deny");
    expect(moved.ask).toEqual(["mcp__github__create_*"]);
    expect(moved.deny).toEqual(["git push *", "*rm -rf*", "kubectl set env *"]);
    expect(moved.default).toBe("ask");
    expect(setRuleMode(perms, "read_file", "allow", "allow")).toBe(perms);
  });

  it("adds trimmed rules once and moves one that was in another list", () => {
    expect(addRule(perms, "  npm test *  ", "allow").allow).toEqual(["read_file", "git status *", "npm test *"]);
    expect(addRule(perms, "read_file", "allow").allow).toEqual(perms.allow);
    const a = addRule(perms, "git push *", "ask");
    expect(a.deny).toEqual(["*rm -rf*"]);
    expect(a.ask).toContain("git push *");
    expect(addRule(perms, "   ", "deny")).toBe(perms);
  });

  it("removes only from the given list", () => {
    expect(removeRule(perms, "git push *", "deny").deny).toEqual(["*rm -rf*"]);
    expect(removeRule(perms, "git push *", "allow").deny).toEqual(perms.deny);
  });
});

describe("rule suggestions", () => {
  const ctx = { tools: ["bash", "read_file", "write_file"], mcpServers: ["github"], recent: ["npm t", "npm t -- --watch", "npm test", "ls -la"], existing: ["read_file"] };

  it("offers a typed command with any arguments, then exactly", () => {
    const s = suggestRules("npm test", ctx);
    expect(s[0]).toEqual({ pattern: "npm test *", hint: "with any arguments" });
    expect(s[1]).toEqual({ pattern: "npm test", hint: "exactly" });
  });

  it("offers tool names, MCP servers and recent commands, never an existing rule", () => {
    expect(suggestRules("w", ctx).map((s) => s.pattern)).toEqual(["write_file", "w *", "w"]);
    expect(suggestRules("read", ctx).map((s) => s.pattern)).not.toContain("read_file");
    expect(suggestRules("mcp", ctx)[0]).toEqual({ pattern: "mcp__github__*", hint: "every github tool" });
    expect(suggestRules("npm t", ctx)).toContainEqual({ pattern: "npm t *", hint: "with any arguments" });
    expect(suggestRules("np", ctx)).toContainEqual({ pattern: "npm t *", hint: "used 2 times recently" });
  });

  it("keeps a subcommand in a command's prefix", () => {
    expect(commandPrefix("git status --short")).toBe("git status");
    expect(commandPrefix("ls -la")).toBe("ls");
    expect(commandPrefix("$(evil)")).toBeNull();
  });
});

describe("credential presets", () => {
  it("names the preset a rule matches, in any order, or Custom", () => {
    expect(presetOf({ api: "http", allow: ["HEAD /**", "GET /**"], ask: [], deny: [] })).toBe("Read-only");
    expect(presetOf({ api: "http", allow: ["GET /**", "HEAD /**"], ask: ["* /**"], deny: [] })).toBe("Read + ask to write");
    expect(presetOf({ api: "http", allow: ["GET /repos/**"], ask: [], deny: [] })).toBe("Custom");
  });
});

function view(): PersonaConfigView {
  return {
    name: "x",
    description: "",
    instructions: "",
    folders: [],
    networkAllow: ["api.github.com"],
    networkInternal: [],
    networkOtherCredentials: [],
    connections: { stub: { rules: [{ credential: "*", api: "kubernetes", allow: ["get *"], ask: ["patch deployments in payments"], deny: [] }] } },
    permissions: { default: "ask", allow: ["read_file"], ask: ["bash", "npm test *"], deny: [] },
    skills: [],
    mcpServers: {},
    memory: { autoBrief: true, briefTokens: 2000 },
    subagents: { agents: [], maxBackground: 4, maxTurns: 200 },
  };
}

describe("allowed for this conversation", () => {
  const list = ["net:registry.npmjs.org", "npm test *", "bash(npm test)", "bash(=rm -rf build)", "write_file", "cred:stub/eks kubernetes:patch deployments in payments"];

  it("lists one row per thing allowed, a command's two rules together", () => {
    const rows = allowanceRows(list);
    expect(rows.map((r) => [r.label, r.text])).toEqual([
      ["Host", "registry.npmjs.org"],
      ["Command", "npm test *"],
      ["Command", "rm -rf build"],
      ["Tool", "write_file"],
      ["stub", "eks: patch deployments in payments"],
    ]);
    expect(rows[1]!.rules).toEqual(["npm test *", "bash(npm test)"]);
  });

  it("keeps each kind in the persona the way its card's Always allow would", () => {
    const kept = keepAllowances(view(), list);
    expect(kept.networkAllow).toEqual(["api.github.com", "registry.npmjs.org"]);
    expect(kept.permissions.allow).toEqual(["read_file", "npm test *", "bash(npm test)", "bash(=rm -rf build)", "write_file"]);
    expect(kept.permissions.ask).toEqual(["bash"]); // the word-for-word ask rule moved
    expect(kept.connections.stub!.rules[0]).toMatchObject({ allow: ["get *", "patch deployments in payments"], ask: [] });
    expect(view().permissions.allow).toEqual(["read_file"]); // not mutated
  });
});
