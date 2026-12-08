import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { collectWorktreeDiff, runWorktreeChecks, withPinnedWorktree } from "./cli.js";
import {
  analyzeSession,
  anonymizeText,
  extractReplayTurns,
  loadAuditEventsForSession,
  loadSessionFile,
  renderSessionAnalysisMarkdown,
} from "./replay.js";
import { renderMarkdownReport } from "./report.js";
import { summarizeTraces } from "./metrics.js";
import { buildReplayMatrix } from "./workloads.js";
import type { CellRunResult } from "./worker.js";

describe("past session profiler and live replay", () => {
  it("loads a persisted v2 session + sibling audit usage rows and profiles costs and Copilot health", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "swan-replay-test-"));
    try {
      const sessionsDir = path.join(dir, "sessions");
      const auditDir = path.join(dir, "audit");
      await fs.mkdir(sessionsDir, { recursive: true });
      await fs.mkdir(auditDir, { recursive: true });

      const sessionPath = path.join(sessionsDir, "s_past1.json");
      await fs.writeFile(
        sessionPath,
        JSON.stringify({
          version: 2,
          summary: {
            id: "s_past1",
            personaId: "dev",
            title: "Audit Swan UI",
            status: "idle",
            createdAt: "2026-12-01T10:00:00.000Z",
            updatedAt: "2026-12-01T10:30:00.000Z",
            model: { provider: "copilot", id: "claude-opus-5-5" },
            usage: { inputTokens: 80_000, outputTokens: 6_000, cacheReadTokens: 40_000, cacheWriteTokens: 0 },
            epoch: 2,
            allowances: [],
            queued: 0,
          },
          items: [
            { kind: "user", id: "it_1", ts: "2026-12-01T10:00:00.000Z", text: "Review /Users/alice/code for alice@example.com with ghp_secret12345" },
            { kind: "user", id: "it_slash", ts: "2026-12-01T10:05:00.000Z", text: "/dream" },
            { kind: "user", id: "it_trig", ts: "2026-12-01T10:06:00.000Z", text: "nightly check", trigger: "schedule nightly" },
            {
              kind: "tool_call",
              id: "tc_1",
              ts: "2026-12-01T10:01:00.000Z",
              name: "bash",
              source: "builtin",
              input: { command: "pnpm test" },
              inputPreview: "pnpm test",
              status: "done",
              output: "x".repeat(25_000),
            },
            { kind: "notice", id: "it_n1", ts: "2026-12-01T10:10:00.000Z", level: "warn", text: "Copilot session was rebuilt; earlier turns were replayed to the model as text." },
            { kind: "receipt", id: "it_r1", ts: "2026-12-01T10:12:00.000Z", action: "rollover", title: "New context", detail: "Context 2", status: "done" },
            { kind: "receipt", id: "it_r2", ts: "2026-12-01T10:12:01.000Z", action: "dream", title: "/dream", detail: "Consolidated", status: "done" },
            { kind: "user", id: "it_2", ts: "2026-12-01T10:15:00.000Z", text: "Now summarize the top 3 UI fixes." },
          ],
          epochs: [
            {
              n: 1,
              model: { provider: "copilot", id: "claude-opus-5-5" },
              frozen: { system: ["Static prompt", "Saved memories"], tools: [{ name: "bash", description: "Run shell" }] },
              messages: [{ role: "user", content: "Review..." }],
              contextTokens: 52_000,
            },
          ],
          carry: null,
          placeholders: {},
          proxyToken: "tok",
        }),
      );

      await fs.writeFile(
        path.join(auditDir, "usage-2026-12-01.jsonl"),
        [
          JSON.stringify({ id: "u1", ts: "2026-12-01T10:01:00.000Z", personaId: "dev", sessionId: "s_past1", epoch: 1, provider: "copilot", providerType: "copilot", model: "claude-opus-5-5", purpose: "foreground", inputTokens: 60_000, outputTokens: 4_000, cacheReadTokens: 30_000, cacheWriteTokens: 0, credits: 3.0, costUsd: null }),
          JSON.stringify({ id: "u2", ts: "2026-12-01T10:12:00.000Z", personaId: "dev", sessionId: "s_past1", epoch: 1, provider: "copilot", providerType: "copilot", model: "claude-opus-5-5", purpose: "checkpoint", inputTokens: 15_000, outputTokens: 1_500, cacheReadTokens: 0, cacheWriteTokens: 0, credits: 1.0, costUsd: null }),
          JSON.stringify({ id: "u3", ts: "2026-12-01T10:12:01.000Z", personaId: "dev", sessionId: "s_past1", epoch: 1, provider: "copilot", providerType: "copilot", model: "claude-opus-5-5", purpose: "dream", inputTokens: 5_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, credits: 1.0, costUsd: null }),
          JSON.stringify({ id: "u_other", ts: "2026-12-01T10:12:01.000Z", personaId: "dev", sessionId: "s_other", epoch: 1, provider: "copilot", providerType: "copilot", model: "claude-opus-5-5", purpose: "foreground", inputTokens: 99_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0, credits: 9.0, costUsd: null }),
        ].join("\n") + "\n",
      );

      const loaded = await loadSessionFile(sessionPath);
      const events = await loadAuditEventsForSession("s_past1", auditDir);
      expect(events).toHaveLength(3);

      const extracted = extractReplayTurns(loaded, { anonymize: true });
      expect(extracted.skippedSlash).toBe(1);
      expect(extracted.skippedTriggers).toBe(1);
      expect(extracted.turns).toHaveLength(2);
      expect(extracted.turns[0]!.text).toBe("Review /Users/[REDACTED]/code for [REDACTED_EMAIL] with [REDACTED_TOKEN]");

      const analysis = analyzeSession(loaded, events);
      expect(analysis.baseline.credits).toBeCloseTo(5.0);
      expect(analysis.baseline.requests).toBe(3);
      expect(analysis.baseline.copilotRebuilds).toBe(1);
      expect(analysis.baseline.rollovers).toBe(1);
      expect(analysis.baseline.dreams).toBe(1);
      expect(analysis.overheadCreditRatio).toBeCloseTo(0.4);
      expect(analysis.observations.some((o) => o.includes("rebuilt"))).toBe(true);
      expect(analysis.observations.some((o) => o.includes("Auxiliary calls"))).toBe(true);
      expect(analysis.observations.some((o) => o.includes("Large tool outputs"))).toBe(true);

      const profileMd = renderSessionAnalysisMarkdown(analysis);
      expect(profileMd).toContain("# Session Cost Profile — Audit Swan UI");
      expect(profileMd).toContain("5.00");

      // Verify baseline vs replay comparison table renders credit deltas cleanly.
      const replayCell = buildReplayMatrix("smoke")[0]!;
      const cellRes: CellRunResult = {
        cell: replayCell,
        trial: 1,
        status: "ok",
        resolvedModels: { flagship: "gemini-4-neon" },
        durationMs: 15_000,
        outputText: "done",
        replayTurnsCompleted: 2,
        traces: [],
        cost: { ...summarizeTraces([]), totals: { ...summarizeTraces([]).totals, credits: 3.5, hasCredits: true } },
      };
      const cmpMd = renderMarkdownReport({
        runId: "r1",
        matrix: "smoke",
        gitRef: "HEAD",
        gitSha: "abcdef1234",
        results: [cellRes],
        baseline: analysis.baseline,
      });
      expect(cmpMd).toContain("## Session Replay Comparison vs Original");
      expect(cmpMd).toContain("**original (recorded)**");
      expect(cmpMd).toContain("-30%");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("redacts tokens, emails, query params, and user paths in anonymizeText", () => {
    const out = anonymizeText("Check https://api.example.com?token=abc123&ok=1 for bob@corp.io at /Users/bob/repo with phs_GITHUB_TOKEN_xyz");
    expect(out).toBe("Check https://api.example.com?token=[REDACTED]&ok=1 for [REDACTED_EMAIL] at /Users/[REDACTED]/repo with [REDACTED_TOKEN]");
  });

  it("isolates per-cell disposable worktrees on any local git repo and collects diff + check outcomes", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "swan-eval-repo-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "eval@example.com"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "Eval"], { cwd: repo });
      await fs.writeFile(path.join(repo, "app.txt"), "hello\n");
      execFileSync("git", ["add", "app.txt"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

      let firstWtPath = "";
      await withPinnedWorktree(repo, "HEAD", async (wt) => {
        firstWtPath = wt;
        await fs.writeFile(path.join(wt, "app.txt"), "hello\nworld\n");
        await fs.writeFile(path.join(wt, "extra.txt"), "new file\n");

        const diff = collectWorktreeDiff(wt);
        expect(diff.filesChanged).toBe(1);
        expect(diff.insertions).toBe(1);
        expect(diff.untrackedFiles).toBe(1);
        expect(diff.summary).toContain("+1/-0 (1f)");
        expect(diff.summary).toContain("+1 new");

        const checks = await runWorktreeChecks(wt, ["grep -q world app.txt", "grep -q missing app.txt"]);
        expect(checks).toHaveLength(2);
        expect(checks[0]!.passed).toBe(true);
        expect(checks[1]!.passed).toBe(false);
        expect(checks[1]!.exitCode).not.toBe(0);

        const cell = buildReplayMatrix("smoke")[0]!;
        const md = renderMarkdownReport({
          runId: "task-test",
          matrix: "smoke",
          gitRef: "repo@HEAD",
          gitSha: "1234567890",
          results: [
            {
              cell,
              trial: 1,
              status: "ok",
              resolvedModels: { flagship: "claude-opus-5-5" },
              durationMs: 12_000,
              outputText: "done",
              checks,
              diff,
              traces: [],
              cost: summarizeTraces([]),
            },
          ],
        });
        expect(md).toContain("## Task Implementation Cost Comparison");
        expect(md).toContain("1/2 fail");
        expect(md).toContain("+1/-0 (1f), +1 new");
        expect(md).toContain("## Failed Checks");
      });

      // Second worktree must be completely clean (no edits leaked from cell 1) and original repo untouched.
      await withPinnedWorktree(repo, "HEAD", async (wt2) => {
        expect(wt2).not.toBe(firstWtPath);
        expect(await fs.readFile(path.join(wt2, "app.txt"), "utf8")).toBe("hello\n");
        expect(collectWorktreeDiff(wt2).summary).toBe("no changes");
      });
      expect(await fs.readFile(path.join(repo, "app.txt"), "utf8")).toBe("hello\n");
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });
});
