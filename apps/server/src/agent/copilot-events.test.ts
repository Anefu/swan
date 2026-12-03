import type { SessionEvent } from "@github/copilot-sdk";
import { describe, expect, it } from "vitest";
import { contextReport, quotaReading } from "./copilot-events.js";
import { sessionTrouble } from "./copilot.js";

const ev = (type: string, data: Record<string, unknown>) => ({ type, data, id: "e1", timestamp: "2026-11-30T12:00:00Z" }) as unknown as SessionEvent;
const quota = (o: Record<string, unknown>) =>
  quotaReading({ quotaId: "premium_interactions", provider: { id: "github", kind: "copilot" }, unit: "requests", accessState: "allowed", capacityState: "available", ...o } as never, new Date("2026-11-30T12:00:00Z"));

describe("contextReport", () => {
  it("takes the runtime's own count and limit from usage_info", () => {
    expect(contextReport(ev("session.usage_info", { currentTokens: 41_000, tokenLimit: 128_000, messagesLength: 12 }))).toEqual({ context: { tokens: 41_000, limit: 128_000 } });
  });

  it("reports a truncation as lost history, with a one-line notice", () => {
    const r = contextReport(
      ev("session.truncation", {
        messagesRemovedDuringTruncation: 14,
        tokensRemovedDuringTruncation: 52_000,
        tokenLimit: 128_000,
        postTruncationTokensInMessages: 90_000,
        postTruncationMessagesLength: 20,
        preTruncationMessagesLength: 34,
        preTruncationTokensInMessages: 142_000,
        performedBy: "runtime",
      }),
    );
    expect(r?.context).toEqual({ tokens: 90_000, limit: 128_000 });
    expect(r?.lost?.reason).toBe("Copilot truncated the context");
    expect(r?.lost?.notice).toBe("Copilot dropped 14 earlier messages (52k tokens) to fit its 128k-token context, so Swan starts a new context from a checkpoint.");
  });

  it("ignores a truncation that removed nothing, and a failed or empty compaction", () => {
    expect(contextReport(ev("session.truncation", { messagesRemovedDuringTruncation: 0, tokensRemovedDuringTruncation: 0, tokenLimit: 128_000 }))).toBeNull();
    expect(contextReport(ev("session.compaction_complete", { success: false, error: "model refused" }))).toBeNull();
    expect(contextReport(ev("session.compaction_complete", { messagesRemoved: 0 }))).toBeNull();
  });

  it("reports a compaction and a clear as lost history", () => {
    expect(contextReport(ev("session.compaction_complete", { messagesRemoved: 1 }))?.lost?.notice).toBe(
      "Copilot summarised 1 earlier message to fit its context, so Swan starts a new context from a checkpoint.",
    );
    expect(contextReport(ev("session.context_cleared", { messagesCleared: 6 }))?.lost?.reason).toBe("Copilot cleared the context");
  });

  it("ignores other events", () => {
    expect(contextReport(ev("assistant.intent", { intent: "Reading files" }))).toBeNull();
  });
});

describe("quotaReading", () => {
  it("uses the authoritative budget when there is one", () => {
    expect(
      quota({
        quantityKind: "authoritative_budget",
        observedAt: "2026-11-30T11:59:00Z",
        budgetMetadata: { consumed: 312, entitlement: 1500, overage: 0, overageAllowedWhenExhausted: false, remainingPercentage: 79.2, resetAtEpochMs: Date.UTC(2026, 11, 1) },
      }),
    ).toEqual({
      id: "premium_interactions",
      label: "Premium requests",
      unit: "requests",
      used: 312,
      limit: 1500,
      remainingPercent: 79.2,
      resetsAt: "2026-12-01T00:00:00.000Z",
      observedAt: "2026-11-30T11:59:00Z",
    });
  });

  it("falls back to entitled and available quantities", () => {
    expect(quota({ entitledQuantity: 300, availableQuantity: 120 })).toMatchObject({ used: 180, limit: 300, remainingPercent: 40 });
  });

  it("marks unlimited and used-up allowances", () => {
    expect(quota({ capacityState: "unlimited", entitledQuantity: -1 })).toMatchObject({ unlimited: true });
    expect(quota({ capacityState: "unlimited", entitledQuantity: -1 })).not.toHaveProperty("limit");
    expect(quota({ capacityState: "exhausted", entitledQuantity: 300, availableQuantity: 0 })).toMatchObject({ exhausted: true, used: 300 });
  });

  it("drops readings that say nothing about an allowance", () => {
    expect(quota({ capacityState: "not_required" })).toBeNull();
    expect(quota({})).toBeNull();
  });

  it("names unknown quotas from their id", () => {
    expect(quota({ quotaId: "agent_hours", entitledQuantity: 10, availableQuantity: 5 })?.label).toBe("Agent hours");
  });
});

describe("what a Copilot error is about", () => {
  it("comes from its type, then its status", () => {
    expect(sessionTrouble({ errorType: "rate_limit" })).toBe("temporary");
    expect(sessionTrouble({ errorType: "quota", statusCode: 402 })).toBe("quota");
    expect(sessionTrouble({ errorType: "authentication" })).toBe("auth");
    expect(sessionTrouble({ errorType: "query", statusCode: 503 })).toBe("temporary");
    expect(sessionTrouble({ errorType: "query", statusCode: 400 })).toBe("rejected");
    expect(sessionTrouble({ errorType: "policy" })).toBeUndefined();
  });
});
