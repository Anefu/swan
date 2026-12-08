import type { TurnPurpose, TurnTrace } from "../agent/providers.js";
import { estimateNormalizedUsd } from "./pricing.js";

export interface BucketMetrics {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  credits: number;
  hasCredits: boolean;
  estUsd: number | null;
  durationMs: number;
  toolCalls: number;
}

export interface CostSummary {
  totals: BucketMetrics;
  byPurpose: Record<TurnPurpose, BucketMetrics>;
  byStage: Record<string, BucketMetrics>;
  byModel: Record<string, BucketMetrics>;
  /** cacheRead / (uncachedInput + cacheRead + cacheWrite), null when 0 total input tokens. */
  cacheHitRate: number | null;
  /** Share of total tokens spent on checkpoint + dream auxiliary calls. */
  overheadTokenRatio: number | null;
  /** Share of total Copilot credits spent on checkpoint + dream auxiliary calls. */
  overheadCreditRatio: number | null;
  /** Average static prefix sizes across non-aux turns (foreground + subagent). */
  prefix: {
    avgSystemPart1Chars: number;
    avgSystemPart2Chars: number;
    avgToolsChars: number;
    maxMessagesChars: number;
    uniqueSystemPart1Hashes: number;
    uniqueToolsHashes: number;
  };
  /** Highest observed epoch number across traces (1-based; 0 if none). */
  maxEpoch: number;
  /** Number of rollover transitions observed (epochs > 1 or checkpoint calls). */
  rollovers: number;
  copilot: {
    rebuilds: number;
    replayedChars: number;
    contextLostCount: number;
    extraInteractions: string[];
    peakContextTokens: number;
    minReportedLimit: number | null;
  };
}

const emptyBucket = (): BucketMetrics => ({
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  credits: 0,
  hasCredits: false,
  estUsd: 0,
  durationMs: 0,
  toolCalls: 0,
});

function addToBucket(b: BucketMetrics, t: TurnTrace, usd: number | null) {
  b.requests += 1;
  b.inputTokens += t.usage.inputTokens;
  b.outputTokens += t.usage.outputTokens;
  b.cacheReadTokens += t.usage.cacheReadTokens;
  b.cacheWriteTokens += t.usage.cacheWriteTokens;
  if (t.credits !== undefined) {
    b.credits += t.credits;
    b.hasCredits = true;
  }
  if (usd === null) b.estUsd = null;
  else if (b.estUsd !== null) b.estUsd += usd;
  b.durationMs += t.durationMs;
  b.toolCalls += t.toolCallCount;
}

const totalTokens = (b: BucketMetrics) => b.inputTokens + b.outputTokens + b.cacheReadTokens + b.cacheWriteTokens;

/** Aggregate raw per-turn traces into a structured cost and runtime-health summary. */
export function summarizeTraces(traces: TurnTrace[]): CostSummary {
  const totals = emptyBucket();
  const byPurpose: Record<TurnPurpose, BucketMetrics> = {
    foreground: emptyBucket(),
    subagent: emptyBucket(),
    checkpoint: emptyBucket(),
    dream: emptyBucket(),
  };
  const byStage: Record<string, BucketMetrics> = {};
  const byModel: Record<string, BucketMetrics> = {};

  let part1Sum = 0;
  let part2Sum = 0;
  let toolsSum = 0;
  let nonAuxCount = 0;
  let maxMessagesChars = 0;
  const part1Hashes = new Set<string>();
  const toolsHashes = new Set<string>();

  let maxEpoch = 0;
  let rebuilds = 0;
  let replayedChars = 0;
  let contextLostCount = 0;
  const extraInteractions: string[] = [];
  let peakContextTokens = 0;
  let minReportedLimit: number | null = null;
  let uncachedInTotal = 0;

  for (const t of traces) {
    const usd = estimateNormalizedUsd(t.model, t.usage, t.providerType);
    addToBucket(totals, t, usd);
    addToBucket(byPurpose[t.purpose], t, usd);
    const stageKey = t.stage ? `${t.purpose}:${t.stage}` : t.label ? `${t.purpose}:${t.label}` : t.purpose;
    addToBucket((byStage[stageKey] ??= emptyBucket()), t, usd);
    addToBucket((byModel[t.model] ??= emptyBucket()), t, usd);

    const uncached = t.providerType === "anthropic" ? t.usage.inputTokens : Math.max(0, t.usage.inputTokens - t.usage.cacheReadTokens);
    uncachedInTotal += uncached;

    if (t.purpose === "foreground" || t.purpose === "subagent") {
      nonAuxCount += 1;
      part1Sum += t.componentChars.systemPart1;
      part2Sum += t.componentChars.systemPart2;
      toolsSum += t.componentChars.tools;
      part1Hashes.add(t.prefixHashes.systemPart1);
      toolsHashes.add(t.prefixHashes.tools);
    }
    if (t.componentChars.messages > maxMessagesChars) maxMessagesChars = t.componentChars.messages;
    if (t.epoch !== undefined && t.epoch > maxEpoch) maxEpoch = t.epoch;

    if (t.copilot?.rebuilt) {
      rebuilds += 1;
      replayedChars += t.copilot.replayedChars;
    }
    if (t.copilot?.extraInteractions?.length) extraInteractions.push(...t.copilot.extraInteractions);
    if (t.contextLost) contextLostCount += 1;
    if (t.context) {
      if (t.context.tokens > peakContextTokens) peakContextTokens = t.context.tokens;
      if (t.context.limit > 0 && (minReportedLimit === null || t.context.limit < minReportedLimit)) minReportedLimit = t.context.limit;
    }
  }

  const allInputDenominator = uncachedInTotal + totals.cacheReadTokens + totals.cacheWriteTokens;
  const cacheHitRate = allInputDenominator > 0 ? totals.cacheReadTokens / allInputDenominator : null;

  const auxTokens = totalTokens(byPurpose.checkpoint) + totalTokens(byPurpose.dream);
  const allTokens = totalTokens(totals);
  const overheadTokenRatio = allTokens > 0 ? auxTokens / allTokens : null;

  const auxCredits = byPurpose.checkpoint.credits + byPurpose.dream.credits;
  const overheadCreditRatio = totals.hasCredits && totals.credits > 0 ? auxCredits / totals.credits : null;

  return {
    totals,
    byPurpose,
    byStage,
    byModel,
    cacheHitRate,
    overheadTokenRatio,
    overheadCreditRatio,
    prefix: {
      avgSystemPart1Chars: nonAuxCount ? Math.round(part1Sum / nonAuxCount) : 0,
      avgSystemPart2Chars: nonAuxCount ? Math.round(part2Sum / nonAuxCount) : 0,
      avgToolsChars: nonAuxCount ? Math.round(toolsSum / nonAuxCount) : 0,
      maxMessagesChars,
      uniqueSystemPart1Hashes: part1Hashes.size,
      uniqueToolsHashes: toolsHashes.size,
    },
    maxEpoch,
    rollovers: Math.max(maxEpoch > 1 ? maxEpoch - 1 : 0, byPurpose.checkpoint.requests),
    copilot: {
      rebuilds,
      replayedChars,
      contextLostCount,
      extraInteractions,
      peakContextTokens,
      minReportedLimit,
    },
  };
}
