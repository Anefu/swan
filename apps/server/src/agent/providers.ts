import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { Effort, ProviderModel, ProviderStatus, QuotaReading, Usage } from "@ph/shared";
import type { SecretStore } from "../secrets.js";
import type { ProviderConfig, Settings } from "../settings.js";
import { errMsg, nowIso, sha256Hex } from "../util.js";
import { messageChars, promptBudget } from "./context-size.js";
import { CopilotProvider } from "./copilot.js";
import type { ToolDef } from "./tools.js";

// The canonical transcript is the Anthropic beta message format; other providers convert.
export type MessageParam = Anthropic.Beta.BetaMessageParam;
export type ContentBlockParam = Anthropic.Beta.BetaContentBlockParam;

/**
 * A system prompt: one text, or parts in order from most to least stable (the part that stays the
 * same across a conversation's contexts first). Providers without prompt caching join the parts.
 */
export type SystemPrompt = string | string[];
export const systemText = (s: SystemPrompt): string => (typeof s === "string" ? s : s.join("\n\n"));

/**
 * Anthropic system blocks with a cache point after each part, so a new context reads the unchanging
 * part from the cache and a sub-agent with the parent's prompt reads all of it. With the request's
 * automatic cache point that is at most 3 of the API's 4. A request that is not cached gets none.
 */
export function systemBlocks(s: SystemPrompt, cache = true): Anthropic.Beta.BetaTextBlockParam[] {
  const parts = (typeof s === "string" ? [s] : s).filter((p) => p.length > 0);
  while (parts.length > 3) parts.splice(0, 2, `${parts[0]}\n\n${parts[1]}`);
  return parts.map((text) => ({ type: "text", text, ...(cache ? { cache_control: { type: "ephemeral" as const } } : {}) }));
}

export type TurnPurpose = "foreground" | "subagent" | "checkpoint" | "dream";

export interface TurnTraceTag {
  purpose: TurnPurpose;
  label?: string;
  stage?: string;
  epoch?: number;
}

export interface CopilotTurnMeta {
  rebuilt: boolean;
  replayedChars: number;
  extraInteractions: string[];
}

export interface TurnTrace {
  ts: string;
  provider: string;
  providerType: string;
  model: string;
  effort?: Effort;
  sessionId?: string;
  purpose: TurnPurpose;
  label?: string;
  stage?: string;
  epoch?: number;
  cache: boolean;
  durationMs: number;
  componentChars: {
    systemPart1: number;
    systemPart2: number;
    tools: number;
    messages: number;
  };
  toolCount: number;
  toolNames: string[];
  messageCount: number;
  prefixHashes: {
    systemPart1: string;
    systemPart2: string;
    tools: string;
  };
  usage: Usage;
  credits?: number;
  stopReason: string;
  toolCallCount: number;
  context?: { tokens: number; limit: number };
  contextLost?: string;
  copilot?: CopilotTurnMeta;
}

export type TurnTraceListener = (ev: TurnTrace) => void;

export interface TurnRequest {
  model: string;
  system: SystemPrompt;
  tools: ToolDef[];
  messages: MessageParam[];
  maxTokens: number;
  effort?: Effort;
  signal: AbortSignal;
  sessionId?: string; // stateful providers (copilot) keep one runtime session per harness session
  /** False for a one-off request (checkpoint, /dream): nothing reads it back, so writing it to the prompt cache only costs more. */
  cache?: boolean;
  /** Optional metadata for cost/eval tracing; ignored by model providers. */
  trace?: TurnTraceTag;
}

export interface TurnCallbacks {
  onBlockStart(index: number, kind: "text" | "thinking"): void;
  onDelta(index: number, kind: "text" | "thinking", text: string): void;
  onBlockStop(index: number): void;
  /** What the model says it is doing now, where the provider reports it (Copilot's assistant.intent). */
  onIntent?(text: string): void;
}

export interface ToolUse {
  id: string;
  name: string;
  input: unknown;
  invalid?: string; // raw input that could not be parsed
}

export interface TurnResult {
  content: ContentBlockParam[]; // append verbatim as the assistant message
  stopReason: string;
  toolUses: ToolUse[];
  usage: Usage;
  notice?: string;
  credits?: number; // provider billing units for this step (Copilot AI credits), when reported
  /** The provider's own count of the context after this step, and its limit, where it reports them. */
  context?: { tokens: number; limit: number };
  /** The provider removed or summarised history on its own; why the next step starts a new context. */
  contextLost?: string;
  /** Copilot runtime session continuity details, when applicable. */
  copilot?: CopilotTurnMeta;
}

/** What kind of trouble it is: temporary (try again later), the sign-in, a used-up quota, or the request itself. */
export type ProviderTrouble = "temporary" | "auth" | "quota" | "rejected";

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly trouble?: ProviderTrouble,
  ) {
    super(message);
  }
}

export function troubleOfStatus(status: number | undefined): ProviderTrouble | undefined {
  if (status === undefined) return undefined;
  if (status === 408 || status === 409 || status === 429 || status >= 500) return "temporary";
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "quota";
  return status >= 400 ? "rejected" : undefined;
}

/** The trouble behind any error of a model request: its type or status, else what it says; undefined when that tells nothing. */
export function troubleOf(e: unknown): ProviderTrouble | undefined {
  if (e instanceof ProviderError && e.trouble) return e.trouble;
  const status = (e as { status?: unknown } | undefined)?.status;
  if (typeof status === "number") return troubleOfStatus(status);
  const cause = (e as { cause?: unknown } | undefined)?.cause;
  return /ECONN(RESET|REFUSED|ABORTED)|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|^terminated$|connection error|\bnetwork\b|timed? ?out|overloaded|rate.?limit|too many requests|\b(429|50[0234]|529)\b/i.test(`${errMsg(e)} ${cause ? errMsg(cause) : ""}`) ? "temporary" : undefined;
}

export interface Provider {
  runTurn(req: TurnRequest, cb: TurnCallbacks): Promise<TurnResult>;
}

// Models on the current API surface: adaptive thinking and effort. Context is managed by Swan's
// own epochs and checkpoints, so provider-side compaction stays off.
const MODERN = /^claude-(fable|mythos|opus|sonnet|haiku)-(5|4-[6-9])/;
// Models that accept server-side refusal fallbacks with `fallbacks: "default"`.
const FALLBACKS = /^claude-(fable-5-1|opus-5-5|opus-5|sonnet-5-5)$/;

class AnthropicProvider implements Provider {
  constructor(
    private cfg: ProviderConfig,
    private apiKey: () => string | undefined,
  ) {}

  async runTurn(req: TurnRequest, cb: TurnCallbacks): Promise<TurnResult> {
    // A new client per turn picks up rotated keys immediately. With no key in the secrets
    // store the SDK falls back to its own resolution (ANTHROPIC_API_KEY, `ant auth login`).
    let client: Anthropic;
    try {
      client = new Anthropic({ apiKey: this.apiKey(), baseURL: this.cfg.baseURL, maxRetries: 3 });
    } catch (e) {
      throw new ProviderError(`No Anthropic credentials: add ${this.cfg.apiKeySecret ?? "ANTHROPIC_API_KEY"} to secrets.yaml (read live, no restart needed). ${errMsg(e)}`, "auth");
    }
    const modern = MODERN.test(req.model);
    const officialApi = !this.cfg.baseURL;
    const betas: Anthropic.Beta.AnthropicBeta[] = [];
    const fallbacks = officialApi && FALLBACKS.test(req.model);
    if (fallbacks) betas.push("server-side-fallback-2026-07-01");

    const params: Anthropic.Beta.MessageCreateParamsStreaming = {
      model: req.model,
      max_tokens: req.maxTokens,
      stream: true,
      system: systemBlocks(req.system, req.cache !== false),
      tools: req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
        // Stream large inputs (file bodies) as generated; every input is validated before running.
        ...(officialApi ? { eager_input_streaming: true } : {}),
      })),
      messages: req.messages,
      ...(req.cache === false ? {} : { cache_control: { type: "ephemeral" as const } }),
      ...(modern
        ? {
            thinking: { type: "adaptive", display: "summarized" },
            output_config: { effort: req.effort ?? "high" },
          }
        : {}),
      ...(fallbacks ? { fallbacks: "default" } : {}),
      ...(betas.length ? { betas } : {}),
    };

    for (let attempt = 0; ; attempt++) {
      try {
        const stream = client.beta.messages.stream(params, { signal: req.signal });
        for await (const ev of stream) {
          if (ev.type === "content_block_start") {
            const t = ev.content_block.type;
            if (t === "text" || t === "thinking") cb.onBlockStart(ev.index, t);
          } else if (ev.type === "content_block_delta") {
            if (ev.delta.type === "text_delta") cb.onDelta(ev.index, "text", ev.delta.text);
            else if (ev.delta.type === "thinking_delta") cb.onDelta(ev.index, "thinking", ev.delta.thinking);
          } else if (ev.type === "content_block_stop") {
            cb.onBlockStop(ev.index);
          }
        }
        const msg = await stream.finalMessage();
        const toolUses: ToolUse[] = [];
        for (const b of msg.content) if (b.type === "tool_use") toolUses.push({ id: b.id, name: b.name, input: b.input });
        let notice: string | undefined;
        if (msg.stop_reason === "refusal") {
          const d = msg.stop_details;
          notice = `The model declined this request${d?.category ? ` (${d.category})` : ""}.${d?.explanation ? ` ${d.explanation}` : ""}`;
        } else if (msg.content.some((b) => b.type === "fallback")) {
          notice = `A fallback model (${msg.model}) completed this turn after a refusal.`;
        }
        return {
          content: msg.content as unknown as ContentBlockParam[],
          stopReason: msg.stop_reason ?? "end_turn",
          toolUses,
          usage: {
            inputTokens: msg.usage.input_tokens,
            outputTokens: msg.usage.output_tokens,
            cacheReadTokens: msg.usage.cache_read_input_tokens ?? 0,
            cacheWriteTokens: msg.usage.cache_creation_input_tokens ?? 0,
          },
          notice,
        };
      } catch (e) {
        if (req.signal.aborted) throw e;
        if (e instanceof Anthropic.AuthenticationError) throw new ProviderError(`Anthropic rejected the API key (${this.cfg.apiKeySecret}): ${e.message}`, "auth");
        if (e instanceof Anthropic.PermissionDeniedError) throw new ProviderError(`Anthropic permission denied: ${e.message}`, "auth");
        if (e instanceof Anthropic.RateLimitError) throw new ProviderError(`Rate limited after retries: ${e.message}`, "temporary");
        if (e instanceof Anthropic.BadRequestError) throw new ProviderError(`Anthropic rejected the request: ${e.message}`, "rejected");
        if (e instanceof Anthropic.APIError) throw new ProviderError(`Anthropic API error ${e.status ?? ""}: ${e.message}`, e.status === undefined ? "temporary" : troubleOfStatus(e.status));
        // Anything else while consuming the stream is a tool input that could not be parsed
        // (eager input streaming). The turn was never appended, so re-issuing is safe.
        if (attempt >= 2 && troubleOf(e) === "temporary") throw new ProviderError(`The connection to Anthropic broke off 3 times: ${errMsg(e)}`, "temporary");
        if (attempt >= 2) throw new ProviderError(`Model produced unparseable tool input 3 times: ${errMsg(e)}`);
      }
    }
  }
}

class OpenAIProvider implements Provider {
  constructor(
    private cfg: ProviderConfig,
    private apiKey: () => string | undefined,
  ) {}

  private toOpenAI(system: string, messages: MessageParam[]): OpenAI.Chat.ChatCompletionMessageParam[] {
    const out: OpenAI.Chat.ChatCompletionMessageParam[] = [{ role: "system", content: system }];
    for (const m of messages) {
      if (typeof m.content === "string") {
        out.push({ role: m.role, content: m.content } as OpenAI.Chat.ChatCompletionMessageParam);
        continue;
      }
      if (m.role === "assistant") {
        const text = m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
        const calls = m.content.flatMap((b) =>
          b.type === "tool_use" ? [{ id: b.id, type: "function" as const, function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }] : [],
        );
        out.push({ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      } else {
        const texts: string[] = [];
        const images: OpenAI.Chat.ChatCompletionContentPartImage[] = [];
        for (const b of m.content ?? []) {
          if (b.type === "image" && b.source.type === "base64") {
            images.push({ type: "image_url", image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } });
            continue;
          }
          if (b.type === "tool_result") {
            const content =
              typeof b.content === "string"
                ? b.content
                : (b.content ?? []).map((c) => (c.type === "text" ? c.text : `[${c.type} omitted]`)).join("\n");
            out.push({ role: "tool", tool_call_id: b.tool_use_id, content: (b.is_error ? "ERROR: " : "") + content });
          } else if (b.type === "text") texts.push(b.text);
        }
        if (images.length) out.push({ role: "user", content: [...images, { type: "text", text: texts.join("\n") || "(image)" }] });
        else if (texts.length) out.push({ role: "user", content: texts.join("\n") });
      }
    }
    return out;
  }

  async runTurn(req: TurnRequest, cb: TurnCallbacks): Promise<TurnResult> {
    const client = new OpenAI({ apiKey: this.apiKey() ?? "not-needed", baseURL: this.cfg.baseURL, maxRetries: 2 });
    const isOpenAI = (this.cfg.baseURL ?? "").includes("api.openai.com");
    let stream;
    try {
      stream = await client.chat.completions.create(
        {
          model: req.model,
          messages: this.toOpenAI(systemText(req.system), req.messages),
          tools: req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } })),
          stream: true,
          ...(isOpenAI ? { stream_options: { include_usage: true }, max_completion_tokens: req.maxTokens } : { max_tokens: req.maxTokens }),
        },
        { signal: req.signal },
      );
    } catch (e) {
      if (req.signal.aborted) throw e;
      if (e instanceof OpenAI.APIError) throw new ProviderError(`${this.cfg.baseURL}: ${e.status ?? ""} ${e.message}`, e.status === undefined ? "temporary" : troubleOfStatus(e.status));
      throw new ProviderError(`cannot reach ${this.cfg.baseURL}: ${errMsg(e)}`, "temporary");
    }
    let text = "";
    let thinkingOpen = false;
    let textOpen = false;
    let finish = "stop";
    const calls = new Map<number, { id: string; name: string; args: string }>();
    const usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    for await (const chunk of stream) {
      if (chunk.usage) {
        usage.inputTokens = chunk.usage.prompt_tokens ?? 0;
        usage.outputTokens = chunk.usage.completion_tokens ?? 0;
        usage.cacheReadTokens = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
      }
      const choice = chunk.choices[0];
      if (!choice) continue;
      const delta = choice.delta as typeof choice.delta & { reasoning_content?: string; reasoning?: string };
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (reasoning) {
        if (!thinkingOpen) cb.onBlockStart(0, "thinking");
        thinkingOpen = true;
        cb.onDelta(0, "thinking", reasoning);
      }
      if (delta.content) {
        if (thinkingOpen) {
          cb.onBlockStop(0);
          thinkingOpen = false;
        }
        if (!textOpen) cb.onBlockStart(1, "text");
        textOpen = true;
        text += delta.content;
        cb.onDelta(1, "text", delta.content);
      }
      for (const tc of delta.tool_calls ?? []) {
        const cur = calls.get(tc.index) ?? { id: "", name: "", args: "" };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.args += tc.function.arguments;
        calls.set(tc.index, cur);
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
    if (thinkingOpen) cb.onBlockStop(0);
    if (textOpen) cb.onBlockStop(1);

    const content: ContentBlockParam[] = [];
    if (text) content.push({ type: "text", text });
    const toolUses: ToolUse[] = [];
    for (const [i, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      const id = c.id || `call_${i}_${Date.now()}`;
      let input: unknown = {};
      let invalid: string | undefined;
      try {
        input = c.args ? JSON.parse(c.args) : {};
      } catch {
        invalid = c.args;
      }
      content.push({ type: "tool_use", id, name: c.name, input: invalid ? {} : (input as Record<string, unknown>) });
      toolUses.push({ id, name: c.name, input, invalid });
    }
    const stopReason = toolUses.length ? "tool_use" : finish === "length" ? "max_tokens" : "end_turn";
    return { content, stopReason, toolUses, usage };
  }
}

export function buildTurnTrace(provider: string, providerType: string, req: TurnRequest, result: TurnResult, durationMs: number): TurnTrace {
  const parts = typeof req.system === "string" ? [req.system] : req.system;
  const part1 = parts[0] ?? "";
  const part2 = parts.slice(1).join("\n\n");
  const toolsJson = JSON.stringify(req.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })));
  return {
    ts: nowIso(),
    provider,
    providerType,
    model: req.model,
    ...(req.effort ? { effort: req.effort } : {}),
    ...(req.sessionId ? { sessionId: req.sessionId } : {}),
    purpose: req.trace?.purpose ?? "foreground",
    ...(req.trace?.label ? { label: req.trace.label } : {}),
    ...(req.trace?.stage ? { stage: req.trace.stage } : {}),
    ...(req.trace?.epoch !== undefined ? { epoch: req.trace.epoch } : {}),
    cache: req.cache !== false,
    durationMs,
    componentChars: {
      systemPart1: part1.length,
      systemPart2: part2.length,
      tools: toolsJson.length,
      messages: messageChars(req.messages),
    },
    toolCount: req.tools.length,
    toolNames: req.tools.map((t) => t.name),
    messageCount: req.messages.length,
    prefixHashes: {
      systemPart1: sha256Hex(part1).slice(0, 16),
      systemPart2: sha256Hex(part2).slice(0, 16),
      tools: sha256Hex(toolsJson).slice(0, 16),
    },
    usage: result.usage,
    ...(result.credits !== undefined ? { credits: result.credits } : {}),
    stopReason: result.stopReason,
    toolCallCount: result.toolUses.length,
    ...(result.context ? { context: result.context } : {}),
    ...(result.contextLost ? { contextLost: result.contextLost } : {}),
    ...(result.copilot ? { copilot: result.copilot } : {}),
  };
}

export class ProviderRegistry {
  // Stateful providers live as long as the harness; the others are created per request.
  private copilot = new Map<string, CopilotProvider>();
  private traceListeners = new Set<TurnTraceListener>();

  constructor(
    private settings: Settings,
    private secrets: SecretStore,
  ) {}

  /** The secret a provider reads: its apiKeySecret, or COPILOT_GITHUB_TOKEN for a copilot provider without one. */
  private secretName(cfg: ProviderConfig): string | undefined {
    return cfg.apiKeySecret ?? (cfg.type === "copilot" ? "COPILOT_GITHUB_TOKEN" : undefined);
  }

  // Provider keys are used host-side only; fall back to the harness's own environment.
  private keyFor(cfg: ProviderConfig) {
    const name = this.secretName(cfg);
    return () => (name ? (this.secrets.value(name) ?? process.env[name]) : undefined);
  }

  private copilotProvider(name: string): CopilotProvider {
    const cfg = this.settings.providers[name];
    if (!cfg || cfg.type !== "copilot") throw new ProviderError(`"${name}" is not a copilot provider`);
    let p = this.copilot.get(name);
    if (!p) {
      p = new CopilotProvider(name, cfg, this.keyFor(cfg), this.settings.mirrors?.npm);
      this.copilot.set(name, p);
    }
    return p;
  }

  private make(name: string): Provider {
    const cfg = this.settings.providers[name];
    if (!cfg) throw new ProviderError(`unknown provider "${name}"`);
    if (cfg.type === "copilot") return this.copilotProvider(name);
    return cfg.type === "anthropic" ? new AnthropicProvider(cfg, this.keyFor(cfg)) : new OpenAIProvider(cfg, this.keyFor(cfg));
  }

  listModels(name: string): Promise<ProviderModel[]> {
    return this.copilotProvider(name).listModels();
  }

  /** The prompt tokens a model takes, where its provider says (Copilot); undefined otherwise or on error. */
  async contextBudget(name: string, modelId: string): Promise<number | undefined> {
    if (this.settings.providers[name]?.type !== "copilot") return undefined;
    try {
      const m = (await this.listModels(name)).find((x) => x.id === modelId);
      return m ? promptBudget(m) : undefined;
    } catch {
      return undefined;
    }
  }

  /** The allowances a provider last reported for its account (Copilot only, after its first request). */
  quotas(name: string): QuotaReading[] {
    return this.settings.providers[name]?.type === "copilot" ? (this.copilot.get(name)?.quotas() ?? []) : [];
  }

  /** Free per-session provider state (the copilot runtime session). */
  releaseSession(sessionId: string) {
    for (const p of this.copilot.values()) void p.release(sessionId);
  }

  async shutdown() {
    await Promise.all([...this.copilot.values()].map((p) => p.shutdown()));
  }

  /** Subscribe to per-turn cost/shape traces (used by evals and tests; zero overhead when unused). */
  onTrace(fn: TurnTraceListener): () => void {
    this.traceListeners.add(fn);
    return () => this.traceListeners.delete(fn);
  }

  async runTurn(provider: string, req: TurnRequest, cb: TurnCallbacks): Promise<TurnResult> {
    if (!this.traceListeners.size) return this.make(provider).runTurn(req, cb);
    const t0 = Date.now();
    const res = await this.make(provider).runTurn(req, cb);
    const providerType = this.settings.providers[provider]?.type ?? "unknown";
    const ev = buildTurnTrace(provider, providerType, req, res, Date.now() - t0);
    for (const fn of this.traceListeners) {
      try {
        fn(ev);
      } catch {}
    }
    return res;
  }

  status(): ProviderStatus[] {
    return Object.entries(this.settings.providers).map(([name, cfg]) => {
      const secret = this.secretName(cfg);
      const hasKey = secret ? !!this.keyFor(cfg)() : true;
      const ready = cfg.type === "copilot" ? hasKey || !!cfg.useLoggedInUser : hasKey;
      const entry = secret ? this.secrets.get(secret) : undefined;
      const inSecrets = !!entry?.value;
      const inEnv = !inSecrets && !!secret && !!process.env[secret];
      return {
        name,
        type: cfg.type,
        baseURL: cfg.baseURL,
        apiKeySecret: secret,
        ready,
        detail:
          cfg.type === "copilot" && !ready
            ? `Add a fine-grained GitHub token with the "Copilot Requests" permission`
            : undefined,
        keyRequired: !!secret,
        keySource: inSecrets ? "secrets" : inEnv ? "env" : cfg.type === "copilot" && cfg.useLoggedInUser ? "login" : null,
        fingerprint: inSecrets ? (entry?.fingerprint ?? null) : null,
        keyUpdatedAt: inSecrets ? (entry?.updatedAt ?? null) : null,
      };
    });
  }
}
