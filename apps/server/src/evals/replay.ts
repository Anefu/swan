/**
 * Past Swan session loader, zero-cost offline cost profiler (`--analyze`), and live replay
 * turn extractor (`--session`). Strictly read-only on user session and audit files.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ChatItem, SessionSummary, Usage } from "@ph/shared";
import { messageChars } from "../agent/context-size.js";
import type { MessageParam, SystemPrompt } from "../agent/providers.js";
import type { UsageEvent, UsagePurpose } from "../usage.js";
import { estimateNormalizedUsd } from "./pricing.js";

const EpochSchema = z.object({
  n: z.number().int(),
  model: z.object({ provider: z.string(), id: z.string() }),
  frozen: z.object({
    system: z.union([z.string(), z.array(z.string())]),
    tools: z.array(z.object({ name: z.string(), description: z.string().optional(), inputSchema: z.record(z.string(), z.unknown()).optional() })),
  }),
  messages: z.array(z.unknown()),
  startedAt: z.string().optional(),
  contextTokens: z.number().optional(),
});

const PersistedSessionSchema = z.object({
  version: z.number().optional(),
  summary: z
    .object({
      id: z.string(),
      personaId: z.string(),
      title: z.string(),
      createdAt: z.string(),
      updatedAt: z.string(),
      model: z.object({ provider: z.string(), id: z.string() }),
      usage: z
        .object({
          inputTokens: z.number().default(0),
          outputTokens: z.number().default(0),
          cacheReadTokens: z.number().default(0),
          cacheWriteTokens: z.number().default(0),
        })
        .default({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      epoch: z.number().default(0),
    })
    .passthrough(),
  items: z.array(z.unknown()).default([]),
  epochs: z.array(EpochSchema).optional(),
  frozen: EpochSchema.shape.frozen.optional(),
  messages: z.array(z.unknown()).optional(),
});

export interface LoadedEpoch {
  n: number;
  model: { provider: string; id: string };
  system: SystemPrompt;
  tools: { name: string; description?: string; inputSchema?: Record<string, unknown> }[];
  messages: MessageParam[];
  startedAt?: string;
  contextTokens?: number;
}

export interface LoadedSession {
  filePath: string;
  summary: SessionSummary;
  items: ChatItem[];
  epochs: LoadedEpoch[];
}

export interface ReplayTurn {
  index: number;
  itemId: string;
  ts: string;
  text: string;
  hadAttachments: boolean;
}

export interface ReplayBaseline {
  sessionId: string;
  title: string;
  model: string;
  providerType: string;
  userTurns: number;
  requests: number;
  usage: Usage;
  credits: number | null;
  estUsd: number | null;
  cacheHitRate: number | null;
  rollovers: number;
  dreams: number;
  copilotRebuilds: number;
  source: "audit" | "session-summary";
}

export interface EpochProfile {
  n: number;
  model: string;
  systemPart1Chars: number;
  systemPart2Chars: number;
  toolsCount: number;
  toolsChars: number;
  messageCount: number;
  messagesChars: number;
  measuredContextTokens?: number;
  auditRequests: number;
  auditCredits: number;
}

export interface ToolProfile {
  name: string;
  calls: number;
  errors: number;
  totalOutputChars: number;
  maxOutputChars: number;
  viaScript: number;
  inSubagent: number;
}

export interface SessionAnalysis {
  baseline: ReplayBaseline;
  personaId: string;
  createdAt: string;
  updatedAt: string;
  totalItems: number;
  replayableTurns: number;
  skippedSlashCommands: number;
  skippedTriggerTurns: number;
  byPurpose: Record<UsagePurpose, { requests: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; credits: number; estUsd: number | null }>;
  overheadTokenRatio: number | null;
  overheadCreditRatio: number | null;
  epochs: EpochProfile[];
  tools: ToolProfile[];
  subagents: { count: number; totalTurns: number; models: Record<string, number> };
  copilotNotices: { rebuilds: number; truncations: number; other: string[] };
  observations: string[];
}

/** Load and validate a persisted Swan session file (v1 or v2), read-only. */
export async function loadSessionFile(filePath: string): Promise<LoadedSession> {
  const abs = path.resolve(filePath);
  const raw = JSON.parse(await fs.readFile(abs, "utf8")) as unknown;
  const parsed = PersistedSessionSchema.parse(raw);
  const epochs: LoadedEpoch[] = parsed.epochs
    ? parsed.epochs.map((e) => ({
        n: e.n,
        model: e.model,
        system: e.frozen.system,
        tools: e.frozen.tools,
        messages: e.messages as MessageParam[],
        startedAt: e.startedAt,
        contextTokens: e.contextTokens,
      }))
    : parsed.frozen
      ? [
          {
            n: 1,
            model: parsed.summary.model,
            system: parsed.frozen.system,
            tools: parsed.frozen.tools,
            messages: (parsed.messages ?? []) as MessageParam[],
            startedAt: parsed.summary.createdAt,
          },
        ]
      : [];
  return {
    filePath: abs,
    summary: parsed.summary as unknown as SessionSummary,
    items: parsed.items as ChatItem[],
    epochs,
  };
}

/** Best-effort redaction of common personal/secret patterns when `--anonymize` is enabled. */
export function anonymizeText(text: string): string {
  return text
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-[A-Za-z0-9_-]{8,}|phs_[A-Za-z0-9_-]+)[A-Za-z0-9_-]*/g, "[REDACTED_TOKEN]")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[REDACTED_EMAIL]")
    .replace(/\/Users\/[^/\s"'`]+/g, "/Users/[REDACTED]")
    .replace(/\/home\/[^/\s"'`]+/g, "/home/[REDACTED]")
    .replace(/([?&](?:token|key|secret|sig|signature|auth|apikey|api_key)=)[^&\s"'`]+/gi, "$1[REDACTED]");
}

/** Extract ordered user prompts from a session for live replay. */
export function extractReplayTurns(
  session: LoadedSession,
  opts: { anonymize?: boolean; maxTurns?: number; includeTriggers?: boolean } = {},
): { turns: ReplayTurn[]; skippedSlash: number; skippedTriggers: number } {
  const turns: ReplayTurn[] = [];
  let skippedSlash = 0;
  let skippedTriggers = 0;

  for (const it of session.items) {
    if (it.kind !== "user") continue;
    if (it.trigger && !opts.includeTriggers) {
      skippedTriggers += 1;
      continue;
    }
    const raw = it.text.trim();
    if (!raw) continue;
    if (raw.startsWith("/")) {
      skippedSlash += 1;
      continue;
    }
    turns.push({
      index: turns.length + 1,
      itemId: it.id,
      ts: it.ts,
      text: opts.anonymize ? anonymizeText(raw) : raw,
      hadAttachments: !!(it.attachments && it.attachments.length),
    });
    if (opts.maxTurns && turns.length >= opts.maxTurns) break;
  }

  return { turns, skippedSlash, skippedTriggers };
}

/** Infer default sibling `audit/` directory from a session path like `~/.swan/sessions/s123.json`. */
export function inferAuditDir(sessionPath: string): string {
  return path.join(path.dirname(path.resolve(sessionPath)), "..", "audit");
}

/** Read all audit `usage-*.jsonl` rows matching `sessionId`, read-only. */
export async function loadAuditEventsForSession(sessionId: string, auditDir: string): Promise<UsageEvent[]> {
  let files: string[];
  try {
    files = (await fs.readdir(auditDir)).filter((f) => f.startsWith("usage-") && f.endsWith(".jsonl")).sort();
  } catch {
    return [];
  }
  const matched: UsageEvent[] = [];
  for (const f of files) {
    let raw: string;
    try {
      raw = await fs.readFile(path.join(auditDir, f), "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      if (!line.trim() || !line.includes(sessionId)) continue;
      try {
        const ev = JSON.parse(line) as UsageEvent;
        if (ev.sessionId === sessionId) matched.push(ev);
      } catch {}
    }
  }
  return matched;
}

const emptyPurpose = () => ({ requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, credits: 0, estUsd: 0 as number | null });

/** Zero-cost offline cost & runtime-health profile of a recorded Swan session. */
export function analyzeSession(session: LoadedSession, auditEvents: UsageEvent[] = []): SessionAnalysis {
  const { turns, skippedSlash, skippedTriggers } = extractReplayTurns(session);
  const byPurpose: SessionAnalysis["byPurpose"] = {
    foreground: emptyPurpose(),
    subagent: emptyPurpose(),
    checkpoint: emptyPurpose(),
    dream: emptyPurpose(),
  };

  let totalUsage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let totalCredits: number | null = null;
  let totalUsd: number | null = 0;
  let uncachedInTotal = 0;
  let providerType = session.summary.model.provider;

  if (auditEvents.length) {
    for (const e of auditEvents) {
      providerType = e.providerType || providerType;
      const b = byPurpose[e.purpose] ?? byPurpose.foreground;
      b.requests += 1;
      b.inputTokens += e.inputTokens;
      b.outputTokens += e.outputTokens;
      b.cacheReadTokens += e.cacheReadTokens;
      b.cacheWriteTokens += e.cacheWriteTokens;
      if (e.credits !== undefined) {
        b.credits += e.credits;
        totalCredits = (totalCredits ?? 0) + e.credits;
      }
      const usd = e.costUsd ?? estimateNormalizedUsd(e.model, e, e.providerType);
      if (usd === null) {
        b.estUsd = null;
        totalUsd = null;
      } else {
        if (b.estUsd !== null) b.estUsd += usd;
        if (totalUsd !== null) totalUsd += usd;
      }
      totalUsage.inputTokens += e.inputTokens;
      totalUsage.outputTokens += e.outputTokens;
      totalUsage.cacheReadTokens += e.cacheReadTokens;
      totalUsage.cacheWriteTokens += e.cacheWriteTokens;
      uncachedInTotal += e.providerType === "anthropic" ? e.inputTokens : Math.max(0, e.inputTokens - e.cacheReadTokens);
    }
  } else {
    totalUsage = { ...session.summary.usage };
    totalUsd = estimateNormalizedUsd(session.summary.model.id, totalUsage, providerType);
    uncachedInTotal = providerType === "anthropic" ? totalUsage.inputTokens : Math.max(0, totalUsage.inputTokens - totalUsage.cacheReadTokens);
  }

  const denom = uncachedInTotal + totalUsage.cacheReadTokens + totalUsage.cacheWriteTokens;
  const cacheHitRate = denom > 0 ? totalUsage.cacheReadTokens / denom : null;

  const toolMap = new Map<string, ToolProfile>();
  let rollovers = 0;
  let dreams = 0;
  const subagents = { count: 0, totalTurns: 0, models: {} as Record<string, number> };
  const copilotNotices = { rebuilds: 0, truncations: 0, other: [] as string[] };

  for (const it of session.items) {
    if (it.kind === "tool_call") {
      const p = toolMap.get(it.name) ?? { name: it.name, calls: 0, errors: 0, totalOutputChars: 0, maxOutputChars: 0, viaScript: 0, inSubagent: 0 };
      p.calls += 1;
      if (it.isError || it.status === "error" || it.status === "denied") p.errors += 1;
      const outLen = it.output?.length ?? 0;
      p.totalOutputChars += outLen;
      if (outLen > p.maxOutputChars) p.maxOutputChars = outLen;
      if (it.via) p.viaScript += 1;
      if (it.parentId) p.inSubagent += 1;
      toolMap.set(it.name, p);

      if (it.agent) {
        subagents.count += 1;
        subagents.totalTurns += it.agent.turns;
        const m = `${it.agent.model.provider}/${it.agent.model.id}`;
        subagents.models[m] = (subagents.models[m] ?? 0) + 1;
      }
    } else if (it.kind === "receipt") {
      if (it.action === "rollover") rollovers += 1;
      if (it.action === "dream") dreams += 1;
    } else if (it.kind === "notice") {
      if (/Copilot session was rebuilt/i.test(it.text)) copilotNotices.rebuilds += 1;
      else if (/Copilot (dropped|summarised|cleared)/i.test(it.text)) copilotNotices.truncations += 1;
      else if (/Copilot/i.test(it.text)) copilotNotices.other.push(it.text.slice(0, 140));
    }
  }

  const epochs: EpochProfile[] = session.epochs.map((e) => {
    const parts = typeof e.system === "string" ? [e.system] : e.system;
    const part1 = parts[0] ?? "";
    const part2 = parts.slice(1).join("\n\n");
    const epochAudit = auditEvents.filter((ev) => ev.epoch === e.n);
    return {
      n: e.n,
      model: `${e.model.provider}/${e.model.id}`,
      systemPart1Chars: part1.length,
      systemPart2Chars: part2.length,
      toolsCount: e.tools.length,
      toolsChars: JSON.stringify(e.tools).length,
      messageCount: e.messages.length,
      messagesChars: messageChars(e.messages),
      ...(e.contextTokens !== undefined ? { measuredContextTokens: e.contextTokens } : {}),
      auditRequests: epochAudit.length,
      auditCredits: epochAudit.reduce((s, x) => s + (x.credits ?? 0), 0),
    };
  });

  const tokSum = (b: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }) =>
    b.inputTokens + b.outputTokens + b.cacheReadTokens + b.cacheWriteTokens;
  const auxTok = tokSum(byPurpose.checkpoint) + tokSum(byPurpose.dream);
  const allTok = tokSum(totalUsage);
  const overheadTokenRatio = auditEvents.length && allTok > 0 ? auxTok / allTok : null;
  const auxCred = byPurpose.checkpoint.credits + byPurpose.dream.credits;
  const overheadCreditRatio = totalCredits && totalCredits > 0 ? auxCred / totalCredits : null;

  const tools = [...toolMap.values()].sort((a, b) => b.totalOutputChars - a.totalOutputChars);
  const observations: string[] = [];
  if (copilotNotices.rebuilds > 0) {
    observations.push(`Copilot rebuilt its SDK session ${copilotNotices.rebuilds} time(s), replaying history as text.`);
  }
  if (copilotNotices.truncations > 0) {
    observations.push(`Copilot truncated/compacted context ${copilotNotices.truncations} time(s) before Swan rolled over — test lowering rolloverAt.`);
  }
  if (cacheHitRate !== null && cacheHitRate < 0.4 && (auditEvents.length >= 4 || epochs.some((e) => e.messageCount >= 6))) {
    observations.push(`Low prompt-cache hit rate (${Math.round(cacheHitRate * 100)}%) across multi-turn work — check for session rebuilds or frequent rollovers.`);
  }
  if (overheadCreditRatio !== null && overheadCreditRatio > 0.15) {
    observations.push(`Auxiliary calls (checkpoint + /dream) consumed ${Math.round(overheadCreditRatio * 100)}% of credits — test a cheaper aux model or rolloverStrategy=minimal/retrieval.`);
  }
  const noisyTools = tools.filter((t) => t.maxOutputChars >= 20_000);
  if (noisyTools.length) {
    observations.push(`Large tool outputs (${noisyTools.map((t) => `${t.name}: max ${Math.round(t.maxOutputChars / 1000)}k chars`).join(", ")}) — test lower toolOutputLimit or swan-tool filtering.`);
  }
  const bigToolsEpoch = epochs.find((e) => e.toolsChars > 35_000);
  if (bigToolsEpoch) {
    observations.push(`High static tool schema overhead (${Math.round(bigToolsEpoch.toolsChars / 1000)}k chars across ${bigToolsEpoch.toolsCount} tools) sent on every turn.`);
  }
  if (!auditEvents.length) {
    observations.push("No matching audit/usage-*.jsonl rows found; showing session summary token totals (pass --audit-dir to include per-purpose credits).");
  }

  return {
    baseline: {
      sessionId: session.summary.id,
      title: session.summary.title,
      model: `${session.summary.model.provider}/${session.summary.model.id}`,
      providerType,
      userTurns: turns.length,
      requests: auditEvents.length,
      usage: totalUsage,
      credits: totalCredits,
      estUsd: totalUsd,
      cacheHitRate,
      rollovers,
      dreams,
      copilotRebuilds: copilotNotices.rebuilds,
      source: auditEvents.length ? "audit" : "session-summary",
    },
    personaId: session.summary.personaId,
    createdAt: session.summary.createdAt,
    updatedAt: session.summary.updatedAt,
    totalItems: session.items.length,
    replayableTurns: turns.length,
    skippedSlashCommands: skippedSlash,
    skippedTriggerTurns: skippedTriggers,
    byPurpose,
    overheadTokenRatio,
    overheadCreditRatio,
    epochs,
    tools,
    subagents,
    copilotNotices,
    observations,
  };
}

const fmtK = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const fmtPct = (n: number | null) => (n === null ? "—" : `${Math.round(n * 100)}%`);

/** Render a clean Markdown cost profile for `pnpm cost-eval --analyze <session.json>`. */
export function renderSessionAnalysisMarkdown(a: SessionAnalysis): string {
  const b = a.baseline;
  const lines: string[] = [];
  lines.push(`# Session Cost Profile — ${b.title}`);
  lines.push("");
  lines.push(`- **Session**: \`${b.sessionId}\` (persona \`${a.personaId}\`)`);
  lines.push(`- **Model**: \`${b.model}\``);
  lines.push(`- **Replayable user turns**: ${a.replayableTurns} (skipped: ${a.skippedSlashCommands} slash, ${a.skippedTriggerTurns} trigger)`);
  lines.push(`- **Credits**: ${b.credits !== null ? b.credits.toFixed(2) : "— (no audit rows)"} · **Est. USD**: ${b.estUsd !== null ? `\$${b.estUsd.toFixed(3)}` : "—"} · **Requests**: ${b.requests || "—"}`);
  lines.push(
    `- **Tokens (in / out / cacheRd / cacheWr)**: ${fmtK(b.usage.inputTokens)} / ${fmtK(b.usage.outputTokens)} / ${fmtK(b.usage.cacheReadTokens)} / ${fmtK(b.usage.cacheWriteTokens)} · **Cache hit**: ${fmtPct(b.cacheHitRate)}`,
  );
  lines.push(`- **Rollovers / Dreams**: ${b.rollovers} / ${b.dreams} · **Copilot rebuilds / truncations**: ${a.copilotNotices.rebuilds} / ${a.copilotNotices.truncations}`);
  lines.push("");

  if (a.observations.length) {
    lines.push("## Observations");
    lines.push("");
    for (const o of a.observations) lines.push(`- ${o}`);
    lines.push("");
  }

  if (b.requests > 0) {
    lines.push("## Spend by Purpose");
    lines.push("");
    lines.push("| Purpose | Requests | Credits | Est. USD | Input | Output | Cache Read |");
    lines.push("|---|---:|---:|---:|---:|---:|---:|");
    for (const p of ["foreground", "subagent", "checkpoint", "dream"] as UsagePurpose[]) {
      const m = a.byPurpose[p];
      if (!m.requests) continue;
      lines.push(`| ${p} | ${m.requests} | ${m.credits.toFixed(2)} | ${m.estUsd !== null ? `\$${m.estUsd.toFixed(3)}` : "—"} | ${fmtK(m.inputTokens)} | ${fmtK(m.outputTokens)} | ${fmtK(m.cacheReadTokens)} |`);
    }
    lines.push("");
  }

  if (a.epochs.length) {
    lines.push("## Epochs");
    lines.push("");
    lines.push("| Epoch | Model | Sys1 / Sys2 (chars) | Tools (n / chars) | Messages (n / chars) | Measured Context | Audit Req / Credits |");
    lines.push("|---:|---|---|---|---|---:|---|");
    for (const e of a.epochs) {
      lines.push(
        `| ${e.n} | ${e.model} | ${fmtK(e.systemPart1Chars)} / ${fmtK(e.systemPart2Chars)} | ${e.toolsCount} / ${fmtK(e.toolsChars)} | ${e.messageCount} / ${fmtK(e.messagesChars)} | ${e.measuredContextTokens ? fmtK(e.measuredContextTokens) : "—"} | ${e.auditRequests} / ${e.auditCredits.toFixed(2)} |`,
      );
    }
    lines.push("");
  }

  if (a.tools.length) {
    lines.push("## Top Tools by Output Volume");
    lines.push("");
    lines.push("| Tool | Calls | Errors | Total Output | Max Output | Sub-agent | via swan-tool |");
    lines.push("|---|---:|---:|---:|---:|---:|---:|");
    for (const t of a.tools.slice(0, 12)) {
      lines.push(`| \`${t.name}\` | ${t.calls} | ${t.errors} | ${fmtK(t.totalOutputChars)} | ${fmtK(t.maxOutputChars)} | ${t.inSubagent} | ${t.viaScript} |`);
    }
    lines.push("");
  }

  if (a.subagents.count > 0) {
    lines.push(`## Sub-agents: ${a.subagents.count} spawned (${a.subagents.totalTurns} turns)`);
    lines.push("");
    for (const [m, n] of Object.entries(a.subagents.models)) lines.push(`- \`${m}\`: ${n}`);
    lines.push("");
  }

  return lines.join("\n");
}
