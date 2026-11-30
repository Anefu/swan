import type { SessionEvent } from "@github/copilot-sdk";
import type { QuotaReading } from "@ph/shared";

/*
 * Copilot runtime events Swan acts on beyond the turn itself: the runtime changing its own context
 * (truncation, compaction, a clear), its context count, and quota readings. Pure, so they can be
 * tested without a runtime.
 */

type Data<T extends SessionEvent["type"]> = Extract<SessionEvent, { type: T }>["data"];
type QuotaState = Data<"session.quota_observation">["observation"];

/** What one event means for Swan's context: the runtime's count, and whether it dropped history. */
export interface ContextReport {
  context?: { tokens: number; limit: number };
  /** The runtime removed or summarised history on its own: a notice for the user, and why to roll over. */
  lost?: { notice: string; reason: string };
}

const k = (n: number) => `${Math.round(n / 1000)}k`;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function contextReport(ev: SessionEvent): ContextReport | null {
  switch (ev.type) {
    case "session.usage_info": {
      const d = ev.data;
      return d.tokenLimit > 0 ? { context: { tokens: d.currentTokens, limit: d.tokenLimit } } : null;
    }
    case "session.truncation": {
      const d = ev.data;
      if (d.messagesRemovedDuringTruncation <= 0 && d.tokensRemovedDuringTruncation <= 0) return null;
      return {
        ...(d.tokenLimit > 0 ? { context: { tokens: d.postTruncationTokensInMessages, limit: d.tokenLimit } } : {}),
        lost: {
          notice: `Copilot dropped ${plural(d.messagesRemovedDuringTruncation, "earlier message")} (${k(d.tokensRemovedDuringTruncation)} tokens) to fit its ${k(d.tokenLimit)}-token context, so Swan starts a new context from a checkpoint.`,
          reason: "Copilot truncated the context",
        },
      };
    }
    case "session.compaction_complete": {
      const d = ev.data;
      // A failed or empty compaction left the runtime's history as it was.
      if (d.error || d.failureReason || !(d.messagesRemoved ?? 0)) return null;
      return {
        lost: {
          notice: `Copilot summarised ${plural(d.messagesRemoved!, "earlier message")} to fit its context, so Swan starts a new context from a checkpoint.`,
          reason: "Copilot compacted the context",
        },
      };
    }
    case "session.context_cleared": {
      if (ev.data.messagesCleared <= 0) return null;
      return {
        lost: {
          notice: `Copilot cleared ${plural(ev.data.messagesCleared, "earlier message")} from its context, so Swan starts a new context from a checkpoint.`,
          reason: "Copilot cleared the context",
        },
      };
    }
    default:
      return null;
  }
}

const QUOTA_LABELS: Record<string, string> = {
  premium_interactions: "Premium requests",
  premium_requests: "Premium requests",
  chat: "Chat",
  completions: "Completions",
};

function label(id: string): string {
  if (QUOTA_LABELS[id]) return QUOTA_LABELS[id];
  const words = id.replace(/[_-]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : "Allowance";
}

const num = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n);

/** A quota observation as Swan shows it; null when it says nothing about an allowance. */
export function quotaReading(q: QuotaState, now = new Date()): QuotaReading | null {
  if (q.capacityState === "not_required" || q.accessState === "not_required") return null;
  const b = q.budgetMetadata;
  const unlimited = q.capacityState === "unlimited" || q.entitledQuantity === -1;
  let used: number | undefined;
  let limit: number | undefined;
  let remainingPercent: number | undefined;
  if (b) {
    used = b.consumed;
    limit = b.entitlement > 0 ? b.entitlement : undefined;
    remainingPercent = b.remainingPercentage;
  } else {
    if (num(q.entitledQuantity) && q.entitledQuantity >= 0) limit = q.entitledQuantity;
    if (num(q.monthlyUsage?.consumedQuantity)) used = q.monthlyUsage!.consumedQuantity;
    else if (limit !== undefined && num(q.availableQuantity)) used = Math.max(0, limit - q.availableQuantity);
    if (limit && used !== undefined) remainingPercent = Math.max(0, 100 - (used / limit) * 100);
  }
  const resetMs = b?.resetAtEpochMs;
  const resetsAt = num(resetMs) ? new Date(resetMs).toISOString() : q.monthlyUsage?.resetOn;
  if (!unlimited && used === undefined && limit === undefined && remainingPercent === undefined && q.capacityState !== "exhausted") return null;
  return {
    id: q.quotaId,
    label: label(q.quotaId),
    unit: q.unit,
    ...(used !== undefined ? { used } : {}),
    ...(limit !== undefined && !unlimited ? { limit } : {}),
    ...(remainingPercent !== undefined && !unlimited ? { remainingPercent: Math.round(remainingPercent * 10) / 10 } : {}),
    ...(unlimited ? { unlimited: true } : {}),
    ...(q.capacityState === "exhausted" ? { exhausted: true } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(b?.resetEstimated ? { resetEstimated: true } : {}),
    observedAt: q.observedAt ?? now.toISOString(),
  };
}
