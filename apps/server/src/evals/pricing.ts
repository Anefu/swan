import type { ProviderModel } from "@ph/shared";

/**
 * Normalized USD per million tokens [input, output, cacheRead, cacheWrite] for cross-model eval
 * comparisons (estimates only, not invoices). Models not listed fall back to null USD while
 * still reporting exact tokens and Copilot AI credits.
 */
export const EVAL_RATES_USD_PER_M: Record<string, [number, number, number, number]> = {
  "claude-fable-5-1": [10, 50, 0.25, 12.5],
  "claude-opus-5-5": [4, 20, 0.2, 5],
  "claude-sonnet-5-5": [2, 10, 0.2, 2.5],
  "claude-haiku-5-5": [0.1, 0.5, 0.01, 0.125],
  "gemini-4-neon": [1.5, 9, 0.15, 1.875],
  "gpt-6-luna": [1.25, 10, 0.125, 1.25],
};

/** Default flagship and worker pools used by the cost-eval matrices. */
export const DEFAULT_MODELS = {
  flagships: ["claude-opus-5-5", "gemini-4-neon"] as const,
  workers: ["gpt-6-luna", "gemini-4-neon"] as const,
};

const ALIASES: Record<string, string> = {
  "opus-5.5": "claude-opus-5-5",
  "opus-5-5": "claude-opus-5-5",
  "opus 5.5": "claude-opus-5-5",
  "claude-opus-5.5": "claude-opus-5-5",
  "gemini 4 neon": "gemini-4-neon",
  "gemini-4-neon": "gemini-4-neon",
  "gpt 6 luna": "gpt-6-luna",
  "gpt-6-luna": "gpt-6-luna",
  "sonnet-5.5": "claude-sonnet-5-5",
  "haiku-5.5": "claude-haiku-5-5",
};

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** Normalize friendly model names ("opus 5.5", "gemini 4 neon", "gpt 6 luna") to canonical ids. */
export function canonicalModelId(raw: string): string {
  const trimmed = raw.trim();
  const key = trimmed.toLowerCase();
  return ALIASES[key] ?? trimmed;
}

/**
 * Resolve a requested model name against a live Copilot model catalog, matching exact id first,
 * then canonical alias, then normalized id/name substring so slight catalog naming differences
 * (e.g. dots vs dashes) still resolve cleanly.
 */
export function resolveCopilotModel(requested: string, available: ProviderModel[]): { id: string; matched: boolean; candidates: string[] } {
  const canon = canonicalModelId(requested);
  const enabled = available.filter((m) => m.enabled);
  const exact = enabled.find((m) => m.id === requested || m.id === canon);
  if (exact) return { id: exact.id, matched: true, candidates: [] };

  const target = norm(canon);
  const fuzzy = enabled.filter((m) => norm(m.id) === target || norm(m.name) === target || norm(m.id).includes(target) || norm(m.name).includes(target));
  if (fuzzy.length === 1) return { id: fuzzy[0].id, matched: true, candidates: [] };
  return { id: canon, matched: false, candidates: fuzzy.length ? fuzzy.map((m) => m.id) : enabled.map((m) => m.id) };
}

/** Estimate normalized USD for one turn from token counts. */
export function estimateNormalizedUsd(
  model: string,
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number },
  providerType?: string,
): number | null {
  const canon = canonicalModelId(model);
  const key = Object.keys(EVAL_RATES_USD_PER_M).find((k) => k === canon || norm(k) === norm(canon));
  if (!key) return null;
  const [inRate, outRate, readRate, writeRate] = EVAL_RATES_USD_PER_M[key];
  // Anthropic inputTokens excludes cached tokens; OpenAI/Copilot inputTokens may include cacheReadTokens.
  const uncachedInput = providerType === "anthropic" ? usage.inputTokens : Math.max(0, usage.inputTokens - usage.cacheReadTokens);
  return (uncachedInput * inRate + usage.outputTokens * outRate + usage.cacheReadTokens * readRate + usage.cacheWriteTokens * writeRate) / 1e6;
}
