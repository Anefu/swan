import type { CellRunResult } from "./worker.js";
import type { FindingCheck } from "./grader.js";
import type { ReplayBaseline } from "./replay.js";

const fmtNum = (n: number, digits = 2) => n.toFixed(digits);
const fmtPct = (n: number | null) => (n === null ? "—" : `${Math.round(n * 100)}%`);
const fmtK = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const fmtSec = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m ${String(Math.round((ms % 60_000) / 1000)).padStart(2, "0")}s`);
const fmtDelta = (val: number, base: number | null) => {
  if (base === null || base <= 0) return "—";
  const pct = Math.round(((val - base) / base) * 100);
  return `${pct > 0 ? "+" : ""}${pct}%`;
};

/** Render a Markdown comparison report from a completed matrix run. */
export function renderMarkdownReport(o: {
  runId: string;
  matrix: string;
  gitRef: string;
  gitSha: string;
  results: CellRunResult[];
  baseline?: ReplayBaseline;
}): string {
  const lines: string[] = [];
  lines.push(`# Swan Cost Eval Report — \`${o.matrix}\`${o.baseline ? ` (Replay: ${o.baseline.title})` : ""}`);
  lines.push("");
  lines.push(`- **Run ID**: \`${o.runId}\``);
  lines.push(`- **Workspace / Commit**: \`${o.gitRef}\`${o.gitSha ? ` (\`${o.gitSha.slice(0, 10)}\`)` : ""}`);
  if (o.baseline) {
    const b = o.baseline;
    lines.push(
      `- **Original session**: \`${b.sessionId}\` (\`${b.model}\`, ${b.userTurns} user turns, ${b.credits !== null ? `${fmtNum(b.credits)} credits` : "no audit credits"}, ${fmtK(b.usage.inputTokens)} in / ${fmtK(b.usage.outputTokens)} out / ${fmtK(b.usage.cacheReadTokens)} cacheRd, ${b.rollovers} rollovers, ${b.copilotRebuilds} Copilot rebuilds)`,
    );
  }
  lines.push(`- **Cells completed**: ${o.results.filter((r) => r.status === "ok").length}/${o.results.length}`);
  const totalCredits = o.results.reduce((s, r) => s + r.cost.totals.credits, 0);
  lines.push(`- **Total Copilot AI credits spent**: ${fmtNum(totalCredits)}`);
  lines.push("");

  if (o.baseline) {
    const b = o.baseline;
    lines.push("## Session Replay Comparison vs Original");
    lines.push("");
    lines.push("| Cell | Model / Config | Status | Turns | Credits | Δ Credits | Est. USD | In / Out / CacheRd | Cache % | Aux % | Rebuilds | Time |");
    lines.push("|---|---|---|---:|---:|---:|---:|---|---:|---:|---:|---:|");
    const baseTok = `${fmtK(b.usage.inputTokens)} / ${fmtK(b.usage.outputTokens)} / ${fmtK(b.usage.cacheReadTokens)}`;
    const baseUsd = b.estUsd !== null ? `\$${fmtNum(b.estUsd, 3)}` : "—";
    lines.push(
      `| **original (recorded)** | \`${b.model}\` | recorded | ${b.userTurns}/${b.userTurns} | ${b.credits !== null ? fmtNum(b.credits) : "—"} | baseline | ${baseUsd} | ${baseTok} | ${fmtPct(b.cacheHitRate)} | — | ${b.copilotRebuilds} | — |`,
    );
    const byCost = [...o.results].sort((a, z) => (a.cost.totals.credits || a.cost.totals.estUsd || Infinity) - (z.cost.totals.credits || z.cost.totals.estUsd || Infinity));
    for (const r of byCost) {
      const c = r.cost;
      const tok = `${fmtK(c.totals.inputTokens)} / ${fmtK(c.totals.outputTokens)} / ${fmtK(c.totals.cacheReadTokens)}`;
      const usd = c.totals.estUsd !== null ? `\$${fmtNum(c.totals.estUsd, 3)}` : "—";
      const delta = b.credits !== null ? fmtDelta(c.totals.credits, b.credits) : c.totals.estUsd !== null ? fmtDelta(c.totals.estUsd, b.estUsd) : "—";
      const turns = `${r.replayTurnsCompleted ?? 0}/${b.userTurns}`;
      const rebuilds = `${c.copilot.rebuilds}${c.copilot.contextLostCount ? ` (${c.copilot.contextLostCount} lost)` : ""}`;
      lines.push(
        `| \`${r.cell.id}\`${r.trial > 1 ? ` #${r.trial}` : ""} | ${r.resolvedModels.flagship} · ${r.cell.description} | ${r.status} | ${turns} | ${fmtNum(c.totals.credits)} | ${delta} | ${usd} | ${tok} | ${fmtPct(c.cacheHitRate)} | ${fmtPct(c.overheadCreditRatio ?? c.overheadTokenRatio)} | ${rebuilds} | ${fmtSec(r.durationMs)} |`,
      );
    }
    lines.push("");
  } else {
    lines.push("## Cost vs Quality Comparison");
    lines.push("");
    lines.push("| Cell | Mode | Models | Status | Credits | Est. USD | In / Out / CacheRd | Cache % | Aux % | Rebuilds | Verified Findings | Findings / Credit | Categories | Time |");
    lines.push("|---|---|---|---|---:|---:|---|---:|---:|---:|---:|---:|---|---:|");

    const sorted = [...o.results].sort((a, b) => {
      const scoreA = a.cost.totals.credits > 0 ? (a.grade?.verifiedFindings ?? 0) / a.cost.totals.credits : 0;
      const scoreB = b.cost.totals.credits > 0 ? (b.grade?.verifiedFindings ?? 0) / b.cost.totals.credits : 0;
      return scoreB - scoreA;
    });

    for (const r of sorted) {
      const c = r.cost;
      const models = r.resolvedModels.worker && r.resolvedModels.worker !== r.resolvedModels.flagship
        ? `${r.resolvedModels.flagship} + ${r.resolvedModels.worker}`
        : r.resolvedModels.flagship;
      const verified = r.grade?.verifiedFindings ?? 0;
      const unique = r.grade?.uniqueFindings ?? 0;
      const perCredit = c.totals.credits > 0 ? fmtNum(verified / c.totals.credits, 2) : "—";
      const cats = r.grade ? `${r.grade.categoriesCovered.length}/4` : "—";
      const usd = c.totals.estUsd !== null ? `\$${fmtNum(c.totals.estUsd, 3)}` : "—";
      const tok = `${fmtK(c.totals.inputTokens)} / ${fmtK(c.totals.outputTokens)} / ${fmtK(c.totals.cacheReadTokens)}`;
      const rebuilds = `${c.copilot.rebuilds}${c.copilot.contextLostCount ? ` (${c.copilot.contextLostCount} lost)` : ""}`;
      lines.push(
        `| \`${r.cell.id}\`${r.trial > 1 ? ` #${r.trial}` : ""} | ${r.cell.mode} | ${models} | ${r.status} | ${fmtNum(c.totals.credits)} | ${usd} | ${tok} | ${fmtPct(c.cacheHitRate)} | ${fmtPct(c.overheadCreditRatio ?? c.overheadTokenRatio)} | ${rebuilds} | ${verified}/${unique} | ${perCredit} | ${cats} | ${fmtSec(r.durationMs)} |`,
      );
    }
    lines.push("");
  }

  lines.push("## Purpose & Prefix Breakdown");
  lines.push("");
  lines.push("| Cell | Req | Tool Calls | Epochs / Rollovers | Avg Sys1 / Sys2 / Tools (chars) | FG Credits | Subagent Credits | Checkpoint Credits | Dream Credits |");
  lines.push("|---|---:|---:|---|---:|---:|---:|---:|---:|");
  for (const r of o.results) {
    const c = r.cost;
    const p = c.byPurpose;
    lines.push(
      `| \`${r.cell.id}\` | ${c.totals.requests} | ${c.totals.toolCalls} | ${c.maxEpoch} / ${c.rollovers} | ${fmtK(c.prefix.avgSystemPart1Chars)} / ${fmtK(c.prefix.avgSystemPart2Chars)} / ${fmtK(c.prefix.avgToolsChars)} | ${fmtNum(p.foreground.credits)} | ${fmtNum(p.subagent.credits)} | ${fmtNum(p.checkpoint.credits)} | ${fmtNum(p.dream.credits)} |`,
    );
  }
  lines.push("");

  const anyJudge = o.results.some((r) => r.judgeSummary);
  if (anyJudge) {
    lines.push("## Rubric Judge Summary");
    lines.push("");
    lines.push("| Cell | Judged | True Positives | High Impact | Avg Specificity | Avg Swan Fit | Judge Credits |");
    lines.push("|---|---:|---:|---:|---:|---:|---:|");
    for (const r of o.results) {
      if (!r.judgeSummary) continue;
      const j = r.judgeSummary;
      lines.push(`| \`${r.cell.id}\` | ${j.judged} | ${j.truePositives} | ${j.highImpact} | ${fmtNum(j.avgSpecificity, 1)}/5 | ${fmtNum(j.avgSwanFit, 1)}/5 | ${fmtNum(j.judgeCredits)} |`);
    }
    lines.push("");
  }

  // Surface top verified Swan codebase improvement findings from the run!
  const best = [...o.results]
    .sort((a, b) => (b.grade?.verifiedFindings ?? 0) - (a.grade?.verifiedFindings ?? 0))
    .find((r) => (r.grade?.verifiedFindings ?? 0) > 0);
  if (best?.grade) {
    const verified: FindingCheck[] = best.grade.checks.filter((c) => c.verified && (!c.judge || c.judge.valid));
    lines.push(`## Verified Swan Review Findings (from \`${best.cell.id}\`)`);
    lines.push("");
    for (const chk of verified.slice(0, 16)) {
      const f = chk.finding;
      const loc = f.lines ? `${chk.normalizedFile}:${f.lines[0]}-${f.lines[1]}` : chk.normalizedFile;
      lines.push(`- **[${f.category} · ${f.severity}] ${f.title}** (\`${loc}\`)`);
      if (f.problem) lines.push(`  - *Problem*: ${f.problem}`);
      if (f.fix) lines.push(`  - *Fix*: ${f.fix}`);
    }
    lines.push("");
  }

  const errors = o.results.filter((r) => r.error);
  if (errors.length) {
    lines.push("## Errors");
    lines.push("");
    for (const r of errors) lines.push(`- \`${r.cell.id}\`: ${r.error}`);
    lines.push("");
  }

  return lines.join("\n");
}
