import fs from "node:fs/promises";
import { beforeEach, describe, expect, it } from "vitest";
import { paths } from "../settings.js";
import { changedRules, dismissRuleOrderNote, ruleOrderNote } from "./rule-order.js";

const perm = (allow: string[], ask: string[]) => ({ default: "ask" as const, allow, ask, deny: [] });

beforeEach(async () => {
  await fs.rm(paths.ruleOrderNote, { force: true });
});

describe("rule order change", () => {
  it("lists ask rules that take calls an allow rule used to let through", () => {
    expect(changedRules(perm(["bash(git *)", "read_file"], ["git push*"]))).toEqual([{ ask: "git push*", allow: ["bash(git *)"] }]);
    expect(changedRules(perm(["mcp__github__*"], ["mcp__github__create_*", "write_file"]))).toEqual([{ ask: "mcp__github__create_*", allow: ["mcp__github__*"] }]);
    expect(changedRules(perm(["bash"], ["kubectl delete *"]))).toEqual([{ ask: "kubectl delete *", allow: ["bash"] }]);
    expect(changedRules(perm(["bash(ls *)"], ["kubectl delete *"]))).toEqual([]);
  });

  it("writes the note once and keeps it until dismissed", async () => {
    await fs.mkdir(paths.home, { recursive: true });
    const personas = [{ id: "ops", name: "Ops", permissions: perm(["bash(git *)"], ["git push*"]) }];
    const note = await ruleOrderNote(personas);
    expect(note?.personas).toEqual([{ personaId: "ops", name: "Ops", rules: [{ ask: "git push*", allow: ["bash(git *)"] }] }]);
    // Personas changed later are not reported: the note describes the switch.
    expect(await ruleOrderNote([])).toEqual(note);
    await dismissRuleOrderNote();
    expect(await ruleOrderNote(personas)).toBeNull();
  });
});
