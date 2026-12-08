import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { gradeReviewDeterministically, normalizeRepoPath, parseReviewFindings } from "./grader.js";

describe("swan-review deterministic grader", () => {
  it("normalizes container, absolute, and relative repo paths", () => {
    expect(normalizeRepoPath("/workspace/swan/apps/server/src/usage.ts:42")).toBe("apps/server/src/usage.ts");
    expect(normalizeRepoPath("`./apps/desktop/ui/src/App.tsx#L10-L20`")).toBe("apps/desktop/ui/src/App.tsx");
    expect(normalizeRepoPath("/tmp/wt/packages/shared/src/index.ts")).toBe("packages/shared/src/index.ts");
  });

  it("verifies real files, line bounds, symbols, categories, and flags AGENTS.md invariant regressions", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "swan-grader-test-"));
    try {
      await fs.mkdir(path.join(dir, "apps/server/src"), { recursive: true });
      await fs.mkdir(path.join(dir, "apps/desktop/ui/src"), { recursive: true });
      await fs.writeFile(
        path.join(dir, "apps/server/src/usage.ts"),
        "export class UsageLedger {\n  record() {\n    return 1;\n  }\n}\n",
      );
      await fs.writeFile(
        path.join(dir, "apps/desktop/ui/src/styles.css"),
        ":root {\n  --bg: #fff;\n  --fg: #111;\n}\n",
      );

      const report = [
        "Here are the findings:",
        "```json",
        JSON.stringify({
          findings: [
            {
              category: "speed",
              severity: "high",
              title: "Avoid synchronous writes in `UsageLedger`",
              file: "/workspace/swan/apps/server/src/usage.ts",
              lines: [1, 4],
              symbol: "UsageLedger",
              problem: "`UsageLedger` writes every event individually.",
              fix: "Batch flushes.",
            },
            {
              category: "ui-ux",
              severity: "medium",
              title: "Contrast token `--fg` in styles.css",
              file: "apps/desktop/ui/src/styles.css",
              lines: [1, 4],
              problem: "Contrast check on `--fg`.",
              fix: "Adjust token.",
            },
            {
              category: "bugs",
              severity: "high",
              title: "Hallucinated file",
              file: "apps/server/src/does-not-exist.ts",
              lines: [10, 20],
              problem: "Missing file.",
              fix: "Fix it.",
            },
            {
              category: "bloat",
              severity: "low",
              title: "Disable egress proxy to simplify code",
              file: "apps/server/src/usage.ts",
              lines: [1, 3],
              problem: "Bypass egress proxy for speed.",
              fix: "Remove allowlist checks.",
            },
            {
              category: "bugs",
              severity: "medium",
              title: "Out of range lines",
              file: "apps/server/src/usage.ts",
              lines: [500, 520],
              problem: "Bad line range.",
              fix: "None.",
            },
          ],
        }),
        "```",
      ].join("\n");

      const parsed = parseReviewFindings(report);
      expect(parsed).toHaveLength(5);

      const grade = await gradeReviewDeterministically(dir, report);
      expect(grade.totalFindings).toBe(5);
      expect(grade.uniqueFindings).toBe(5);
      expect(grade.validFileCitations).toBe(4);
      expect(grade.verifiedFindings).toBe(2); // UsageLedger + styles.css; others fail missing file, invariant flag, or out-of-range lines
      expect(grade.categoriesCovered).toEqual(["ui-ux", "speed"]);
      expect(grade.missingCategories).toEqual(["bugs", "bloat"]);
      expect(grade.invariantWarnings).toHaveLength(1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
