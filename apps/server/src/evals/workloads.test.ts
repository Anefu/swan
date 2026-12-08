import { describe, expect, it } from "vitest";
import { parsePlaybook } from "../playbooks/source.js";
import { effectiveCellCreditLimit } from "./cli.js";
import { renderMarkdownReport } from "./report.js";
import { buildMatrix, buildReplayMatrix, reviewPlaybookSource, reviewPromptForCell, taskPlaybookSource, taskSubagentPrompt } from "./workloads.js";
import { summarizeTraces } from "./metrics.js";
import type { CellRunResult } from "./worker.js";

describe("cost-eval matrices, playbooks, and reporting", () => {
  it("builds all matrices with expected flagship & worker model pools", () => {
    const models = buildMatrix("models");
    expect(models.map((c) => c.flagshipModel)).toContain("claude-opus-5-5");
    expect(models.map((c) => c.flagshipModel)).toContain("gemini-4-neon");
    expect(models.map((c) => c.workerModel)).toContain("gpt-6-luna");
    expect(models.map((c) => c.workerModel)).toContain("gemini-4-neon");

    expect(buildMatrix("rollover").map((c) => c.rolloverStrategy)).toEqual(expect.arrayContaining(["full", "minimal", "retrieval"]));
    expect(buildMatrix("memory").map((c) => c.distractorMemories)).toEqual(expect.arrayContaining([0, 50, 150]));
    expect(buildMatrix("playbooks").some((c) => c.playbookSharedContext)).toBe(true);
    expect(buildMatrix("playbooks").some((c) => c.playbookScopedTools)).toBe(true);
    expect(buildMatrix("playbooks").some((c) => c.mode === "subagents" && c.subagentContext === "fork")).toBe(true);
    expect(buildMatrix("effort").map((c) => c.effort)).toEqual(["low", "medium", "high"]);
    expect(buildMatrix("all").length).toBeGreaterThan(15);
  });

  it("generates valid Swan playbook sources for fresh-parallel, shared (`as:`), and scoped tools", async () => {
    const [pbFresh, pbShared, pbScoped] = [
      buildMatrix("playbooks").find((c) => c.id === "pb-fresh-steps")!,
      buildMatrix("playbooks").find((c) => c.id === "pb-shared-as")!,
      buildMatrix("playbooks").find((c) => c.id === "pb-fresh-scoped")!,
    ];

    const freshSrc = reviewPlaybookSource(pbFresh);
    const sharedSrc = reviewPlaybookSource(pbShared);
    const scopedSrc = reviewPlaybookSource(pbScoped);

    expect(freshSrc).toContain("Promise.all");
    expect(freshSrc).not.toContain('as: "reviewer"');
    expect(sharedSrc).toContain('as: "reviewer"');
    expect(sharedSrc).not.toContain("Promise.all");
    expect(scopedSrc).toContain('tools: ["read_file", "list_dir", "grep", "bash"]');
    expect(reviewPromptForCell(buildMatrix("playbooks").find((c) => c.id === "pb-subagents-brief")!)).toContain('context: "brief"');

    // Verify all generated playbook sources pass Swan's real QuickJS parser & meta validator.
    for (const src of [freshSrc, sharedSrc, scopedSrc]) {
      const parsed = await parsePlaybook(src);
      expect(parsed.meta.name).toBe("cost-eval-swan-review");
    }
  });

  it("renders a markdown comparison table and verified findings section", () => {
    const cell = buildMatrix("smoke")[0]!;
    const result: CellRunResult = {
      cell,
      trial: 1,
      status: "ok",
      resolvedModels: { flagship: "claude-opus-5-5" },
      durationMs: 42_000,
      outputText: "ok",
      traces: [],
      cost: summarizeTraces([]),
      grade: {
        totalFindings: 2,
        uniqueFindings: 2,
        validFileCitations: 2,
        validLineCitations: 2,
        symbolVerifiedFindings: 2,
        verifiedFindings: 2,
        citationValidityRate: 1,
        categoriesCovered: ["ui-ux", "speed"],
        missingCategories: ["bugs", "bloat"],
        invariantWarnings: [],
        checks: [
          {
            finding: { category: "speed", severity: "high", title: "Batch disk writes", file: "apps/server/src/usage.ts", lines: [75, 82], problem: "Writes per call", fix: "Debounce writes" },
            normalizedFile: "apps/server/src/usage.ts",
            fileExists: true,
            linesValid: true,
            symbolMatched: true,
            verified: true,
          },
        ],
      },
    };
    const md = renderMarkdownReport({ runId: "test-run", matrix: "smoke", gitRef: "HEAD", gitSha: "1234567890abcdef", results: [result] });
    expect(md).toContain("# Swan Cost Eval Report — `smoke`");
    expect(md).toContain("`smoke-conv`");
    expect(md).toContain("Batch disk writes");
    expect(md).toContain("apps/server/src/usage.ts:75-82");
  });

  it("derives mid-cell credit caps from remaining --budget-credits and --cell-credits", () => {
    expect(effectiveCellCreditLimit(undefined, 50, 0)).toBe(50);
    expect(effectiveCellCreditLimit(undefined, 50, 32.5)).toBe(17.5);
    expect(effectiveCellCreditLimit(15, 50, 0)).toBe(15);
    expect(effectiveCellCreditLimit(15, 50, 42)).toBe(8);
    expect(effectiveCellCreditLimit(15, undefined, 20)).toBe(15);
    expect(effectiveCellCreditLimit(undefined, undefined, 20)).toBeUndefined();
  });

  it("builds real conversation, subagents, and 3-stage playbook cells for --task / --session playbooks", async () => {
    const cells = buildReplayMatrix("playbooks", { workload: "task-implement", creditLimit: 20, maxTurns: 24 });
    expect(cells.map((c) => c.mode)).toEqual(["conversation", "subagents", "subagents", "playbook", "playbook", "playbook", "playbook"]);

    const pbFresh = cells.find((c) => c.id === "task-pb-fresh")!;
    const pbShared = cells.find((c) => c.id === "task-pb-shared-as")!;
    const pbMixed = cells.find((c) => c.id === "task-pb-mixed")!;
    const subBrief = cells.find((c) => c.id === "task-subagents-brief")!;

    expect(taskSubagentPrompt("Implement feature X", subBrief)).toContain('context: "brief"');

    for (const c of [pbFresh, pbShared, pbMixed]) {
      const src = taskPlaybookSource(c, "Implement feature X", ["pnpm typecheck", "pnpm test"]);
      expect(src).toContain("credits: 20");
      expect(src).toContain("const check =");
      if (c.playbookSharedContext) expect(src).toContain('as: "builder"');
      if (c.playbookScopedTools) expect(src).toContain('tools: ["read_file", "write_file", "edit_file", "list_dir", "grep", "bash"]');
      const parsed = await parsePlaybook(src);
      expect(parsed.meta.name).toBe("cost-eval-task");
      expect(parsed.meta.limits.credits).toBe(20);
    }
  });
});
