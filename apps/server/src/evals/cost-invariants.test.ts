/**
 * Tier 1 offline CI cost-regression suite.
 * Runs in `pnpm test` with zero network, zero Podman, and zero API keys.
 * Guards Swan's structural cost invariants across prompt/tool budgets, prompt-cache
 * prefix stability, context rollover strategies, memory brief & dreaming limits,
 * playbook context reuse, Copilot session continuity, and trace attribution.
 */
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ChatItem } from "@ph/shared";
import { MemoryStore } from "../memory.js";
import { paths } from "../settings.js";
import { UsageLedger } from "../usage.js";
import { nowIso } from "../util.js";
import { buildTurnTrace, systemBlocks, systemText, type MessageParam, type SystemPrompt, type TurnRequest, type TurnResult, type TurnTrace } from "../agent/providers.js";
import { Session, SessionManager, STEP_RESULT, type SessionDeps, type StepContext } from "../agent/session.js";
import { zodTool, type ToolDef } from "../agent/tools.js";
import { summarizeTraces } from "./metrics.js";
import { canonicalModelId, estimateNormalizedUsd, resolveCopilotModel } from "./pricing.js";

let personaSeq = 0;

beforeAll(async () => {
  await fs.mkdir(paths.sessions, { recursive: true });
});

interface SimTurnReply {
  text?: string;
  toolUses?: { name: string; input: Record<string, unknown> }[];
  outputTokens?: number;
  credits?: number;
  context?: { tokens: number; limit: number };
  contextLost?: string;
  rebuilt?: boolean;
  replayedChars?: number;
}

/**
 * Harness helper wired with real SessionManager, MemoryStore, UsageLedger, and a simulated
 * prefix-caching provider that records exact TurnTrace events.
 */
function makeEvalSession(
  opts: {
    rolloverStrategy?: "full" | "minimal" | "retrieval";
    rolloverAt?: number;
    contextLimitTokens?: number;
    autoBrief?: boolean;
    briefTokens?: number;
    autoDream?: boolean;
    model?: { provider: string; id: string };
    auxModel?: { provider: string; id: string };
    extraTools?: ToolDef[];
  } = {},
) {
  const pid = `cost_eval_${++personaSeq}`;
  const model = opts.model ?? { provider: "anthropic", id: "claude-opus-5-5" };
  const persona = {
    id: pid,
    folders: [{ hostPath: "/tmp/repo", mountPath: "/workspace/repo", mode: "ro" as const }],
    errors: [],
    config: {
      name: "CostEval",
      instructions: "Review carefully and cite file paths.",
      skills: [],
      model,
      connections: {},
      network: { allow: [], internal: [], otherCredentials: [] },
      sandbox: {},
      subagents: { agents: [], maxBackground: 4, maxTurns: 50 },
      memory: {
        autoBrief: opts.autoBrief ?? true,
        briefTokens: opts.briefTokens ?? 1500,
        autoDream: opts.autoDream ?? false,
      },
      permissions: { default: "allow" as const, allow: [], ask: [], deny: [] },
      unattended: { allow: [], credentials: {}, maxTurnsPerDay: 30 },
    },
  };

  const traces: TurnTrace[] = [];
  const rawRequests: { provider: string; req: TurnRequest }[] = [];
  const cachedPrefixes = new Set<string>();
  let script: (turnIndex: number, req: TurnRequest) => SimTurnReply = () => ({ text: "ok" });
  let auxScript: (purpose: string, system: string, prompt: string) => string = (purpose) =>
    purpose === "dream"
      ? JSON.stringify({ add: [], revise: [], merge: [], archive: [] })
      : JSON.stringify({ objective: "Review Swan", constraints: ["No regressions"], completed: ["Checked server"], nextAction: "Check UI", sources: [] });

  const usage = new UsageLedger();
  const memory = new MemoryStore();

  const deps = {
    personas: { get: (id: string) => (id === pid ? persona : undefined), namedRefs: () => [] },
    skills: { get: () => undefined },
    settings: {
      defaultModel: model,
      providers: {
        anthropic: { type: "anthropic" },
        copilot: { type: "copilot" },
      },
      rolloverStrategy: opts.rolloverStrategy ?? "full",
      contextLimitTokens: opts.contextLimitTokens ?? 200_000,
      rolloverAt: opts.rolloverAt ?? 0.75,
      toolOutputLimit: 30_000,
      bashTimeoutMs: 30_000,
    },
    memory,
    usage,
    proxy: { register: vi.fn(), unregister: vi.fn() },
    connections: Object.assign(new EventEmitter(), { usable: () => undefined }),
    catalog: { list: async () => [] },
    auxModel: opts.auxModel,
    broadcast: vi.fn(),
    onApprovalsChanged: vi.fn(),
    providers: {
      releaseSession: vi.fn(),
      status: () => [
        { name: "anthropic", ready: true },
        { name: "copilot", ready: true },
      ],
      runTurn: vi.fn(async (provider: string, req: TurnRequest): Promise<TurnResult> => {
        rawRequests.push({ provider, req: { ...req, messages: structuredClone(req.messages) } });
        const t0 = Date.now();
        const providerType = provider === "copilot" ? "copilot" : "anthropic";
        const purpose = req.trace?.purpose ?? (req.tools.length === 0 ? "checkpoint" : "foreground");

        // Compute realistic simulated tokens + prompt-cache hit/write behavior from actual payload sizes.
        const parts = typeof req.system === "string" ? [req.system] : req.system;
        const part1Tokens = Math.ceil((parts[0] ?? "").length / 3.5);
        const part2Tokens = Math.ceil(parts.slice(1).join("\n\n").length / 3.5);
        const toolsTokens = Math.ceil(JSON.stringify(req.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))).length / 3.5);
        const msgTokens = Math.ceil(JSON.stringify(req.messages).length / 3.5);

        const part1Key = `${provider}:${req.model}:p1:${parts[0] ?? ""}`;
        const fullPrefixKey = `${part1Key}:p2:${parts.slice(1).join("\n\n")}:tools:${req.tools.map((t) => t.name).join(",")}`;
        let cacheReadTokens = 0;
        let cacheWriteTokens = 0;
        let inputTokens = part1Tokens + part2Tokens + toolsTokens + msgTokens;

        if (req.cache !== false) {
          if (cachedPrefixes.has(fullPrefixKey)) {
            cacheReadTokens = part1Tokens + part2Tokens + toolsTokens;
            inputTokens = msgTokens;
          } else if (cachedPrefixes.has(part1Key)) {
            cacheReadTokens = part1Tokens;
            cacheWriteTokens = part2Tokens + toolsTokens;
            inputTokens = msgTokens;
            cachedPrefixes.add(fullPrefixKey);
          } else {
            cacheWriteTokens = part1Tokens + part2Tokens + toolsTokens;
            inputTokens = msgTokens;
            cachedPrefixes.add(part1Key);
            cachedPrefixes.add(fullPrefixKey);
          }
        }

        let res: TurnResult;
        if (purpose === "checkpoint" || purpose === "dream") {
          const text = auxScript(purpose, systemText(req.system), String(req.messages[0]?.content ?? ""));
          res = {
            content: [{ type: "text", text }],
            stopReason: "end_turn",
            toolUses: [],
            usage: { inputTokens, outputTokens: Math.max(20, Math.ceil(text.length / 3.5)), cacheReadTokens, cacheWriteTokens },
            credits: providerType === "copilot" ? 0.5 : undefined,
          };
        } else {
          const reply = script(rawRequests.length, req);
          const uses = (reply.toolUses ?? []).map((u, idx) => ({ type: "tool_use" as const, id: `tu_${rawRequests.length}_${idx}`, name: u.name, input: u.input }));
          const content = [...(reply.text ? [{ type: "text" as const, text: reply.text }] : []), ...uses];
          res = {
            content,
            stopReason: uses.length ? "tool_use" : "end_turn",
            toolUses: uses,
            usage: { inputTokens, outputTokens: reply.outputTokens ?? 60, cacheReadTokens, cacheWriteTokens },
            ...(reply.credits !== undefined ? { credits: reply.credits } : {}),
            ...(reply.context ? { context: reply.context } : {}),
            ...(reply.contextLost ? { contextLost: reply.contextLost } : {}),
            ...(reply.rebuilt !== undefined ? { copilot: { rebuilt: reply.rebuilt, replayedChars: reply.replayedChars ?? 0, extraInteractions: [] } } : {}),
          };
        }

        traces.push(buildTurnTrace(provider, providerType, req, res, Math.max(1, Date.now() - t0)));
        return res;
      }),
    },
    runtime: { stopSession: vi.fn(async () => {}) },
    diffs: { removeSession: vi.fn(async () => {}) },
    attachments: { removeSession: vi.fn(async () => {}) },
    tracker: { list: vi.fn(async () => []), upsert: vi.fn(), remove: vi.fn() },
  } as unknown as SessionDeps;

  const manager = new SessionManager(deps);
  const session = manager.create(pid, "Eval Conversation");
  const inner = session as unknown as {
    hostTools(skills: boolean): ToolDef[];
    agentTools(): Promise<ToolDef[]>;
    liveTools: Map<string, ToolDef>;
    openEpoch(): Promise<void>;
    rollover(reason: string): Promise<void>;
    addItem(it: ChatItem): void;
    epoch: { n: number; frozen: { system: SystemPrompt; tools: { name: string; description: string; inputSchema: Record<string, unknown> }[] }; messages: MessageParam[]; contextTokens?: number };
    carry: string | null;
    stepReady: () => Promise<void>;
  };

  async function initTools() {
    const tools = [...inner.hostTools(false), ...(await inner.agentTools()), ...(opts.extraTools ?? [])];
    inner.liveTools = new Map(tools.map((t) => [t.name, t]));
    inner.stepReady = async () => void (inner.epoch ?? (await inner.openEpoch()));
  }

  return {
    pid,
    deps,
    memory,
    usage,
    manager,
    session,
    inner,
    traces,
    rawRequests,
    initTools,
    setScript: (fn: typeof script) => void (script = fn),
    setAuxScript: (fn: typeof auxScript) => void (auxScript = fn),
    cleanup: async () => {
      for (const s of manager.list(pid)) await manager.remove(s.id);
    },
  };
}

describe("Tier 1 cost invariants: prompt & tool schema budgets", () => {
  it("keeps conversation system prompt and tool schemas within regression ceilings", async () => {
    const t = makeEvalSession();
    await t.initTools();
    await t.inner.openEpoch();

    const sys = t.inner.epoch.frozen.system as string[];
    const part1 = sys[0] ?? "";
    const toolsJson = JSON.stringify(t.inner.epoch.frozen.tools);

    // Tight regression bounds: catches accidental multi-KB prompt or schema bloat in CI.
    expect(part1.length).toBeGreaterThan(500);
    expect(part1.length).toBeLessThan(8_000);
    expect(toolsJson.length).toBeLessThan(45_000);
    await t.cleanup();
  });

  it("strips conversation-only tools from playbook steps and shrinks schema further when scoped", async () => {
    const t = makeEvalSession();
    await t.initTools();
    await t.inner.openEpoch();

    const convToolsChars = JSON.stringify(t.inner.epoch.frozen.tools).length;
    const convToolNames = new Set(t.inner.epoch.frozen.tools.map((x) => x.name));

    let answerVal: unknown;
    const resultTool = zodTool({
      name: STEP_RESULT,
      description: "Answer",
      schema: z.object({ ok: z.boolean() }),
      preview: () => "ok",
      run: async (i) => ((answerVal = i), { text: "Recorded." }),
    });

    t.setScript(() => ({ toolUses: [{ name: STEP_RESULT, input: { ok: true } }] }));
    await t.session.stepAgent({
      label: "default-step",
      brief: "Inspect the repo",
      resultTool,
      hasResult: () => answerVal !== undefined,
      maxTurns: 5,
      unattended: false,
      signal: new AbortController().signal,
      overBudget: () => null,
    });

    const defaultStepTrace = t.traces.at(-1)!;
    expect(defaultStepTrace.purpose).toBe("subagent");
    expect(defaultStepTrace.label).toBe("default-step");
    expect(defaultStepTrace.componentChars.tools).toBeLessThan(convToolsChars);
    // Conversation-only tools (agent management, plan, schedule, watch, show_diff) must not bloat steps.
    for (const forbidden of ["agent", "agent_message", "plan", "watch", "show_diff", "ask_user"]) {
      expect(convToolNames.has(forbidden) || forbidden === "watch").toBe(true);
      expect(defaultStepTrace.toolNames).not.toContain(forbidden);
    }

    // Scoped step (`tools: ["read_file", "grep"]`) should cut tool schema overhead drastically.
    answerVal = undefined;
    await t.session.stepAgent({
      label: "scoped-step",
      brief: "Read one file",
      tools: ["read_file", "grep"],
      resultTool,
      hasResult: () => answerVal !== undefined,
      maxTurns: 5,
      unattended: false,
      signal: new AbortController().signal,
      overBudget: () => null,
    });
    const scopedStepTrace = t.traces.at(-1)!;
    expect(scopedStepTrace.toolCount).toBe(3); // read_file, grep, result
    expect(scopedStepTrace.componentChars.tools).toBeLessThan(defaultStepTrace.componentChars.tools * 0.35);
    await t.cleanup();
  });
});

describe("Tier 1 cost invariants: prompt-cache prefix stability", () => {
  it("preserves systemPart1 and tools hashes across rollovers and marks aux calls non-cacheable", async () => {
    const t = makeEvalSession({ autoBrief: true, autoDream: true });
    await t.initTools();
    await t.memory.add(t.pid, { content: "Keep UI minimal using styles.css tokens.", type: "preference", origin: "user", sources: [], by: "user" });
    await t.inner.openEpoch();

    const epoch1Sys = t.inner.epoch.frozen.system as string[];
    const epoch1Tools = JSON.stringify(t.inner.epoch.frozen.tools);
    const blocksCached = systemBlocks(epoch1Sys, true);
    expect(blocksCached).toHaveLength(2);
    expect(blocksCached.every((b) => b.cache_control?.type === "ephemeral")).toBe(true);

    t.inner.addItem({ kind: "user", id: "it_1", ts: nowIso(), text: "Review apps/server" });
    await t.inner.rollover("context reached 75%");

    const epoch2Sys = t.inner.epoch.frozen.system as string[];
    const epoch2Tools = JSON.stringify(t.inner.epoch.frozen.tools);
    expect(epoch2Sys[0]).toBe(epoch1Sys[0]); // Part 1 stays cache-hit across epochs
    expect(epoch2Tools).toBe(epoch1Tools);
    expect(epoch2Sys[1]).toContain("condensed into a checkpoint");

    // Both checkpoint and dream aux calls must opt out of prompt caching.
    const auxTraces = t.traces.filter((x) => x.purpose === "checkpoint" || x.purpose === "dream");
    expect(auxTraces.length).toBeGreaterThanOrEqual(2);
    expect(auxTraces.every((x) => x.cache === false)).toBe(true);
    expect(systemBlocks("one-off aux prompt", false).every((b) => !b.cache_control)).toBe(true);
    await t.cleanup();
  });

  it("keeps fork() prompt and tools byte-identical for warm cache on turn 1", async () => {
    const t = makeEvalSession({ autoBrief: true });
    await t.initTools();
    await t.memory.add(t.pid, { content: "Prefer pnpm test.", type: "procedure", origin: "observation", sources: [], by: "agent" });
    await t.inner.openEpoch();
    t.inner.epoch.messages.push({ role: "user", content: "Inspect usage.ts" }, { role: "assistant", content: [{ type: "text", text: "Looking now." }] });

    const forked = t.session.fork("Forked eval");
    const fEpoch = (forked as unknown as { epoch: typeof t.inner.epoch }).epoch;
    expect(fEpoch.frozen.system).toEqual(t.inner.epoch.frozen.system);
    expect(fEpoch.frozen.tools).toEqual(t.inner.epoch.frozen.tools);
    expect(fEpoch.messages).toEqual(t.inner.epoch.messages);
    await t.cleanup();
  });
});

describe("Tier 1 cost invariants: rollover strategies & tail-room accounting", () => {
  it("retrieval incurs zero checkpoint calls while minimal carries a smaller tail than full", async () => {
    const runWith = async (strategy: "full" | "minimal" | "retrieval") => {
      const t = makeEvalSession({ rolloverStrategy: strategy, autoDream: false });
      await t.initTools();
      await t.inner.openEpoch();
      for (let i = 0; i < 10; i++) {
        t.inner.addItem({ kind: "user", id: `it_u_${i}`, ts: nowIso(), text: `Turn ${i}: ${"detail ".repeat(400)}` });
      }
      await t.inner.rollover("context reached 75%");
      const summary = summarizeTraces(t.traces);
      const carryLen = (t.inner.carry ?? "").length;
      await t.cleanup();
      return { summary, carryLen };
    };

    const full = await runWith("full");
    const minimal = await runWith("minimal");
    const retrieval = await runWith("retrieval");

    expect(retrieval.summary.byPurpose.checkpoint.requests).toBe(0);
    expect(minimal.summary.byPurpose.checkpoint.requests).toBe(1);
    expect(full.summary.byPurpose.checkpoint.requests).toBe(1);
    expect(retrieval.carryLen).toBeLessThan(minimal.carryLen);
    expect(minimal.carryLen).toBeLessThan(full.carryLen);
  });
});

describe("Tier 1 cost invariants: memory brief packing & dream bounds", () => {
  it("respects briefTokens budget, skips oversized records, prioritizes pinned & relevant records, and omits when disabled", async () => {
    const t = makeEvalSession({ autoBrief: true, briefTokens: 250 }); // 1000 chars budget
    await t.memory.add(t.pid, { content: "Pinned rule: never weaken proxy invariants.", type: "decision", origin: "user", sources: [], pinned: true, by: "user" });
    await t.memory.add(t.pid, { content: `Huge irrelevant wall of text ${"z".repeat(1500)}`, type: "observation", origin: "observation", sources: [], by: "agent" });
    await t.memory.add(t.pid, { content: "Copilot sessions rebuild when transcript diverges.", type: "observation", origin: "observation", sources: [], by: "agent" });
    for (let i = 0; i < 40; i++) {
      await t.memory.add(t.pid, { content: `Distractor note ${i} about unrelated build tooling.`, type: "episode", origin: "observation", sources: [], by: "agent" });
    }

    const brief = await t.memory.brief(t.pid, 250 * 4, "Investigate Copilot rebuild costs");
    expect(brief.length).toBeLessThanOrEqual(250 * 4 + 40); // newlines between lines
    expect(brief).toContain("Pinned rule: never weaken proxy invariants.");
    expect(brief).toContain("Copilot sessions rebuild when transcript diverges.");
    expect(brief).not.toContain("Huge irrelevant wall of text");

    // autoBrief: false should inject zero memory lines into systemPart2.
    t.deps.personas.get(t.pid)!.config!.memory.autoBrief = false;
    await t.initTools();
    await t.inner.openEpoch();
    expect(systemText(t.inner.epoch.frozen.system)).not.toContain("Saved memories");
    await t.cleanup();
  });

  it("supports auxModel override for /dream and checkpoint cost experiments", async () => {
    const t = makeEvalSession({
      model: { provider: "copilot", id: "claude-opus-5-5" },
      auxModel: { provider: "copilot", id: "gpt-6-luna" },
      autoDream: true,
    });
    await t.initTools();
    await t.inner.openEpoch();
    t.inner.addItem({ kind: "user", id: "it_m1", ts: nowIso(), text: "Always benchmark credits and quality together." });
    await t.inner.rollover("test");

    const auxTraces = t.traces.filter((x) => x.purpose === "checkpoint" || x.purpose === "dream");
    expect(auxTraces.length).toBe(2);
    expect(auxTraces.every((x) => x.model === "gpt-6-luna")).toBe(true);
    await t.cleanup();
  });
});

describe("Tier 1 cost invariants: playbook shared context, Copilot sessionKey & credit limits", () => {
  it("reuses StepContext and sessionKey across named (`as:`) playbook steps without prompt drift", async () => {
    const t = makeEvalSession({ model: { provider: "copilot", id: "claude-opus-5-5" } });
    await t.initTools();

    let saved: StepContext | null = null;
    let answerVal: unknown;
    const mkResult = () =>
      zodTool({
        name: STEP_RESULT,
        description: "Answer",
        schema: z.object({ ok: z.boolean() }),
        preview: () => "ok",
        run: async (i) => ((answerVal = i), { text: "Recorded." }),
      });

    t.setScript(() => ({ toolUses: [{ name: STEP_RESULT, input: { ok: true } }], credits: 1.0 }));
    await t.session.stepAgent({
      label: "stage-1",
      brief: "Review apps/server",
      resultTool: mkResult(),
      hasResult: () => answerVal !== undefined,
      maxTurns: 5,
      unattended: false,
      signal: new AbortController().signal,
      overBudget: () => null,
      sessionKey: "reviewer",
      keep: async (c) => void (saved = structuredClone(c)),
    });
    expect(saved).not.toBeNull();

    answerVal = undefined;
    await t.session.stepAgent({
      label: "stage-2",
      brief: "Review apps/desktop/ui",
      resultTool: mkResult(),
      hasResult: () => answerVal !== undefined,
      maxTurns: 5,
      unattended: false,
      signal: new AbortController().signal,
      overBudget: () => null,
      sessionKey: "reviewer",
      resume: { context: saved, message: "Next task: review apps/desktop/ui", next: true },
      keep: async (c) => void (saved = structuredClone(c)),
    });

    expect(t.traces).toHaveLength(2);
    expect(t.traces[0]!.sessionId).toBe(t.traces[1]!.sessionId); // Same Copilot sessionKey reused
    expect(t.traces[0]!.prefixHashes.systemPart1).toBe(t.traces[1]!.prefixHashes.systemPart1);
    expect(t.traces[0]!.prefixHashes.systemPart2).toBe(t.traces[1]!.prefixHashes.systemPart2);
    expect(t.traces[1]!.messageCount).toBeGreaterThan(t.traces[0]!.messageCount);
    await t.cleanup();
  });

  it("stops a step cleanly once overBudget reports a Copilot credit limit was reached", async () => {
    const t = makeEvalSession({ model: { provider: "copilot", id: "claude-opus-5-5" } });
    await t.initTools();
    let spentCredits = 0;
    let turn = 0;
    const look = zodTool({ name: "look", description: "Look", schema: z.object({}), preview: () => "look", run: async () => ({ text: "ok" }) });
    t.inner.liveTools.set("look", look);
    await t.inner.openEpoch();

    t.setScript(() => {
      turn += 1;
      spentCredits += 0.6;
      return { toolUses: [{ name: "look", input: {} }], credits: 0.6 };
    });

    const resultTool = zodTool({ name: STEP_RESULT, description: "Answer", schema: z.object({ ok: z.boolean() }), preview: () => "ok", run: async () => ({ text: "done" }) });
    const out = await t.session.stepAgent({
      label: "credit-bounded",
      brief: "Inspect until credit limit",
      resultTool,
      hasResult: () => false,
      maxTurns: 10,
      unattended: false,
      signal: new AbortController().signal,
      overBudget: () => (spentCredits >= 1.0 ? "credit limit (1.0) reached" : null),
    });

    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toContain("credit limit");
    expect(turn).toBe(2); // 0.6 -> 1.2 >= 1.0 -> stopped before turn 3
    await t.cleanup();
  });
});

describe("metrics aggregation & pricing helpers", () => {
  it("computes cache hit rate, overhead ratios, and Copilot rebuild health accurately", () => {
    const mk = (overrides: Partial<TurnTrace>): TurnTrace => ({
      ts: nowIso(),
      provider: "copilot",
      providerType: "copilot",
      model: "claude-opus-5-5",
      purpose: "foreground",
      cache: true,
      durationMs: 1000,
      componentChars: { systemPart1: 4000, systemPart2: 1200, tools: 15000, messages: 2000 },
      toolCount: 10,
      toolNames: ["read_file"],
      messageCount: 2,
      prefixHashes: { systemPart1: "aaa", systemPart2: "bbb", tools: "ccc" },
      usage: { inputTokens: 10_000, outputTokens: 1_000, cacheReadTokens: 8_000, cacheWriteTokens: 0 },
      credits: 1.0,
      stopReason: "end_turn",
      toolCallCount: 1,
      ...overrides,
    });

    const summary = summarizeTraces([
      mk({ epoch: 1, credits: 1.0, usage: { inputTokens: 10_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 8_000 } }),
      mk({ epoch: 1, credits: 0.5, usage: { inputTokens: 12_000, outputTokens: 500, cacheReadTokens: 10_000, cacheWriteTokens: 0 }, copilot: { rebuilt: true, replayedChars: 12_500, extraInteractions: ["title"] }, contextLost: "Copilot truncated" }),
      mk({ epoch: 1, purpose: "checkpoint", cache: false, credits: 0.5, usage: { inputTokens: 4_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 } }),
    ]);

    expect(summary.totals.requests).toBe(3);
    expect(summary.totals.credits).toBeCloseTo(2.0);
    expect(summary.overheadCreditRatio).toBeCloseTo(0.25);
    expect(summary.cacheHitRate).toBeGreaterThan(0.25);
    expect(summary.prefix.uniqueSystemPart1Hashes).toBe(1);
    expect(summary.copilot.rebuilds).toBe(1);
    expect(summary.copilot.replayedChars).toBe(12_500);
    expect(summary.copilot.contextLostCount).toBe(1);
    expect(summary.copilot.extraInteractions).toEqual(["title"]);
  });

  it("normalizes model aliases and resolves Copilot catalog ids", () => {
    expect(canonicalModelId("opus 5.5")).toBe("claude-opus-5-5");
    expect(canonicalModelId("gemini 4 neon")).toBe("gemini-4-neon");
    expect(canonicalModelId("gpt 6 luna")).toBe("gpt-6-luna");
    expect(estimateNormalizedUsd("gemini 4 neon", { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0 }, "copilot")).toBeCloseTo(2.4);

    const catalog = [
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", enabled: true, vision: false, reasoningEfforts: [] },
      { id: "gemini-4-neon", name: "Gemini 4 Neon", enabled: true, vision: false, reasoningEfforts: [] },
      { id: "gpt-6-luna", name: "GPT-6 Luna", enabled: true, vision: false, reasoningEfforts: [] },
    ];
    expect(resolveCopilotModel("opus 5.5", catalog)).toEqual({ id: "claude-opus-5-5", matched: true, candidates: [] });
    expect(resolveCopilotModel("gpt 6 luna", catalog)).toEqual({ id: "gpt-6-luna", matched: true, candidates: [] });
  });
});
