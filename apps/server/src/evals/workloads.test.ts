import { describe, expect, it } from "vitest";
import { parsePlaybook } from "../playbooks/source.js";
import { renderMarkdownReport } from "./report.js";
import { buildMatrix, reviewPlaybookSource, reviewPromptForCell } from "./workloads.js";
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
});
