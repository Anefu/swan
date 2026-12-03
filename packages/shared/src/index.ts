// Wire protocol shared by the harness server and the web UI.
// REST carries commands and queries; one WebSocket (/api/ws) carries live events.

export type ProviderType = "anthropic" | "openai" | "copilot";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type FolderMode = "ro" | "rw";
export type PermissionMode = "allow" | "ask" | "deny";

// ---------- Personas (workspaces) ----------

export interface FolderMount {
  hostPath: string; // absolute path on the Mac
  mountPath: string; // path inside the sandbox, e.g. /workspace/api
  mode: FolderMode;
}

export interface McpServerSummary {
  name: string;
  kind: "stdio" | "http"; // stdio runs inside the sandbox; http is called from the host
  target: string; // command line or URL (never contains secret values)
}

export interface PersonaSummary {
  id: string; // file stem of personas/<id>.yaml
  name: string;
  description: string;
  model: { provider: string; id: string; effort?: Effort };
  folders: FolderMount[];
  skills: string[];
  hasSandboxTools: boolean; // sandbox.tools is set: an export carries them
  mcpServers: McpServerSummary[];
  connections: string[]; // connection names the persona's rules use
  credentials: string[]; // "<connection>/<name>" refs its rules name
  missingCredentials: string[]; // refs with no usable value right now (missing, expired, needs sign-in)
  networkAllow: string[]; // host patterns reachable from the sandbox
  networkInternal: string[]; // also reachable, and may resolve to private (company) addresses
  networkOtherCredentials: string[]; // credential hosts that may also get credentials not from Swan
  errors: string[]; // validation problems; a persona with errors cannot start sessions
  // Workspace mode: the file changed outside Swan; it keeps its last approved settings until the
  // user accepts the change (GET/POST /api/personas/:id/outside-change).
  changedOutside?: boolean;
}

/** A persona file changed outside Swan: the settings in use, and the file now. */
export interface PersonaOutsideChange {
  approved: string; // YAML
  changed: string;
  hash: string; // of `changed`, sent back to accept exactly what was reviewed
}

export interface PersonaSource {
  id: string;
  yaml: string;
}

// ---------- Connections ----------
// Every credential an agent can use comes from a connection defined in config.yaml. `static`
// connections read values from secrets.yaml / secrets.env; `command` connections run a wrapper
// that speaks connection protocol v1 (docs/connection-protocol-v1.schema.json).

export type ConnectionType = "static" | "command";
export type ConnectionState =
  | "ready" // every credential usable
  | "incomplete" // static: some credentials have no value
  | "signing_in" // command: waiting for the user to finish a device-code sign-in
  | "login_required" // command: needs a sign-in
  | "error"
  | "unknown"; // command: not checked yet (checked when a session needs it)
export type CredentialKind = "static" | "bearer" | "header" | "basic" | "aws-sigv4";
export type RuleApi = "kubernetes" | "aws" | "http";

export interface ConnectionCredentialStatus {
  name: string; // unique within the connection
  ref: string; // "<connection>/<name>"
  kind: CredentialKind;
  present: boolean; // has a usable value now (not expired)
  source: "yaml" | "env" | "command" | null;
  hosts: string[];
  injects: boolean;
  env?: string; // static: sandbox variable that holds the placeholder
  fingerprint: string | null; // first 8 hex chars of sha256(value)
  expiresAt: string | null;
  updatedAt: string | null;
  usedBy: string[]; // persona ids whose rules name it
}

export interface DeviceCode {
  verificationUri: string;
  userCode: string;
  verificationUriComplete?: string;
  expiresAt?: string;
}

export interface ConnectionStatus {
  name: string;
  type: ConnectionType;
  state: ConnectionState;
  message: string | null; // from the wrapper, or why it is incomplete / failed
  hosts: string[]; // command: upper bound for every credential's hosts
  command?: string[]; // command: the wrapper argv from config.yaml
  expiresAt: string | null; // earliest credential expiry
  lastRenewedAt: string | null;
  signIn: DeviceCode | null; // pending device-code sign-in
  credentials: ConnectionCredentialStatus[];
  usedBy: string[];
}

export interface CredentialUpsert {
  value?: string; // omit to keep the existing value (e.g. only change hosts)
  hosts?: string[];
  inject?: { header: string; format: string } | null; // format uses {value}, e.g. "Bearer {value}"
  env?: string | null; // sandbox variable; default: the credential name
}

export interface CredentialRule {
  credential: string; // name or glob within the connection
  api: RuleApi;
  allow?: string[];
  ask?: string[];
  deny?: string[];
}

export interface PersonaConnection {
  rules: CredentialRule[];
}

/**
 * One-time note after tool permissions changed from deny → allow → ask to deny → ask → allow:
 * ask rules that now take calls an allow rule used to let through.
 */
export interface RuleOrderNote {
  at: string;
  personas: { personaId: string; name: string; rules: { ask: string; allow: string[] }[] }[];
}

/** One-time note after converting the earlier secrets format. */
export interface MigrationNote {
  at: string;
  moved: string[]; // e.g. "GITHUB_TOKEN → github/GITHUB_TOKEN"
  personas: string[]; // persona ids whose credentials became rules
  kept: string[]; // host-less entries left in secrets.yaml
  problems: string[];
}

// ---------- Skills ----------

export interface SkillSummary {
  name: string;
  description: string;
  hostPath: string;
  source: string; // which skills directory it came from
}

// ---------- Sessions ----------

export type SessionStatus =
  | "starting" // container + MCP servers coming up
  | "idle" // waiting for the user
  | "running" // model or tools working
  | "awaiting_approval" // at least one tool call needs a decision
  | "error"
  | "stopped"; // container gone; sending a message resumes it

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface SessionSummary {
  id: string;
  personaId: string;
  title: string;
  trigger?: string; // started by this schedule or watcher, not by the user
  runId?: string; // hosts a run (a playbook's, or a schedule's or watcher's turn): shown on the run's page, not in the list
  checkout?: string; // the goal's own git worktree, in the sandbox: its commands and agents work there
  status: SessionStatus;
  statusDetail?: string; // e.g. the error text, or "starting MCP server github"
  createdAt: string;
  updatedAt: string;
  model: { provider: string; id: string };
  usage: Usage;
  epoch: number; // current context epoch (starts at 1)
  allowances: string[]; // "Allow for this conversation" rules; cleared on stop, interrupt or restart
  queued: number; // user messages waiting: to steer the next model step, or for the turn to end
  pending?: QueuedMessage[]; // the user's messages sent while the agent worked, not yet read
  archived?: boolean; // kept, but out of the conversation list
  forkedFrom?: string; // title of the conversation it was forked from
  messages?: number; // the user's messages in the transcript (0: an empty conversation)
  // The latest request's context, split by source: instructions and memory, tool definitions, the conversation.
  context?: { usedTokens: number; limitTokens: number; estimated: boolean; parts: { system: number; tools: number; messages: number } };
  intent?: string; // what the model says it is doing now ("Checking the configmap"), while it works
  plan?: PlanState; // the steps of the task at hand, from the agent's plan tool (later also a playbook run)
}

// ---------- Plan ----------
// The agent's checklist for the task at hand, set with its `plan` tool. The app shows it above the
// message box when it has PLAN_MIN_STEPS or more steps. A playbook run fills the same list.

export type PlanStepStatus = "pending" | "in_progress" | "done";
export interface PlanStep {
  text: string;
  status: PlanStepStatus;
}
export interface PlanState {
  source: "agent" | "playbook";
  title?: string; // a playbook's name; the agent's plan has none
  steps: PlanStep[];
  updatedAt: string;
  itemId?: string; // the plan tool call that set it
}
export const PLAN_MIN_STEPS = 3;

/**
 * Output of a command while it runs, shown in its line before the result. Only the last
 * LIVE_OUTPUT_MAX characters are kept; `dropped` counts what was cut from the start. The final
 * result replaces it when the command ends.
 */
export interface LiveOutput {
  text: string;
  dropped: number;
}
export const LIVE_OUTPUT_MAX = 256 * 1024;
/** How often a running command's new output is sent to the window. */
export const LIVE_OUTPUT_INTERVAL_MS = 150;

/**
 * Whether the app shows the plan: enough steps, and something left to do. The agent lists every step
 * up front, so its plan closes with the last one. A playbook's list holds only the steps reached so
 * far, all done between two steps, so it stays while work goes on (the run clears it when it ends).
 */
export function planVisible(plan: PlanState | undefined, working: boolean): boolean {
  if (!plan || plan.steps.length < PLAN_MIN_STEPS) return false;
  return plan.steps.some((s) => s.status !== "done") || (plan.source === "playbook" && working);
}

/** A message the user sent while the agent worked. Until it is read it can be edited or removed. */
export interface QueuedMessage {
  id: string;
  text: string;
  mode: "steer" | "next"; // steer: read before the next step; next: starts a turn when this one ends
  attachments?: AttachmentMeta[];
}

export type ToolCallStatus =
  | "pending_approval"
  | "running"
  | "done"
  | "error"
  | "denied"
  | "interrupted";

export type ChatItem =
  | { kind: "user"; id: string; ts: string; text: string; attachments?: AttachmentMeta[]; mentions?: Mention[]; trigger?: string } // trigger: the watcher or schedule that sent it
  | { kind: "assistant_text"; id: string; ts: string; text: string; streaming?: boolean }
  | { kind: "thinking"; id: string; ts: string; text: string; streaming?: boolean }
  | {
      kind: "tool_call";
      id: string; // tool_use id
      ts: string;
      name: string; // e.g. bash, read_file, mcp__github__create_issue
      source: "builtin" | "mcp" | "skill";
      input: unknown;
      inputPreview: string; // one-line summary for collapsed display
      status: ToolCallStatus;
      output?: string;
      isError?: boolean;
      durationMs?: number;
      approvalReason?: string; // why it needs approval (matched rule)
      reason?: string; // why the agent wants it, in its words
      description?: string; // on bash: what the command does, in a few plain words (the line's label)
      answer?: string; // on ask_user: what the user answered, for the line
      uncoveredCommands?: string[]; // while pending: parts of a command line no allow rule covers
      allowPatterns?: string[]; // while pending: "npm test *", what "until stopped" and "always" would allow
      denyReason?: string;
      parentId?: string; // set on calls made by a sub-agent: the id of its `agent` call
      via?: string; // set on calls a command made with swan-tool: the id of its `bash` call
      agent?: AgentRun; // on `agent` calls: the sub-agent it started, kept current while it runs
    }
  | { kind: "notice"; id: string; ts: string; level: "info" | "warn" | "error"; text: string }
  // One-line record of a harness action: /dream, a context rollover, a queued steering message.
  | { kind: "receipt"; id: string; ts: string; action: "dream" | "rollover" | "steer" | "command" | "agent"; title: string; detail: string; status: "running" | "done" | "error" }
  // A command connection needs the user to sign in. Only the user sees the code and opens the link.
  | {
      kind: "sign_in";
      id: string;
      ts: string;
      connection: string;
      state: "starting" | "waiting" | "done" | "cancelled" | "failed";
      code?: DeviceCode;
      message?: string;
    }
  // Requests the proxy sent without the credential because no rule allowed them. Grouped per
  // credential and rule within a minute.
  | {
      kind: "credential_blocked";
      id: string;
      ts: string;
      credential: string; // ref
      api: RuleApi;
      rule: string | null; // the deny pattern, or null for "no rule"
      operations: string[]; // described requests, newest last (at most 5)
      count: number;
      suggestion: string; // allow pattern that would match the latest request
    };

// allow: this call (network: until the turn ends); allow_session: for this conversation (until
// stopped); allow_always: for this conversation plus a persona change; deny.
/** A sub-agent started by an `agent` call. */
export interface AgentRun {
  id: string; // what agent_message / agent_stop take
  name: string; // the persona's sub-agent, or "auto"
  model: { provider: string; id: string; effort?: Effort };
  auto: boolean; // the parent chose the model (an auto sub-agent)
  context: "brief" | "fork";
  background: boolean;
  maxTurns: number;
  turns: number;
  state: "running" | "asking" | "done" | "error" | "stopped";
  question?: string; // while asking
  brief: string;
  startedAt: string;
  endedAt?: string;
}

export type ApprovalDecision = "allow" | "allow_session" | "allow_always" | "deny";

export interface ApprovalBody {
  decision: ApprovalDecision;
  reason?: string; // shown to the model when denying
  pattern?: string; // allow_session on a network card: the `*.domain` it offered instead of the host
  answer?: { selected: string[]; other?: string }; // for ask_user: the options chosen, or the user's own words
}

export interface ToolSummary {
  name: string;
  source: "builtin" | "mcp" | "skill";
  server?: string;
  description: string;
  permission: PermissionMode; // effective rule for this persona
}

// ---------- Egress (network audit) ----------

export type EgressDecision =
  | "injected" // MITM'd, one or more credentials substituted/injected
  | "inspected" // MITM'd, nothing injected
  | "tunneled" // allowed, passed through without TLS interception
  | "blocked";

export interface EgressEvent {
  id: string;
  ts: string;
  sessionId: string | null;
  personaId: string | null;
  method: string; // CONNECT, GET, POST...
  host: string;
  port: number;
  path?: string; // only known for inspected/injected/plain-http requests
  status?: number;
  decision: EgressDecision;
  credentials: string[]; // refs used, never values
  denied?: { credential: string; operation: string; rule: string | null }[]; // sent without the credential
  reason?: string; // why blocked
  via?: "proxy"; // through the company proxy (config.yaml `proxy`)
  dns?: "proxy"; // the name didn't resolve here and the company proxy resolved it (`proxy.remoteDns`): its address wasn't checked
  internal?: boolean; // to an address on a company network (a persona's internal host)
  durationMs?: number;
  bytesUp?: number;
  bytesDown?: number;
}

// ---------- Runtime ----------

export interface RuntimeStatus {
  runtime: string; // "podman"
  available: boolean;
  version: string | null;
  imageReady: boolean;
  imageTag: string | null;
  networkReady: boolean;
  relayRunning: boolean;
  proxyPort: number;
  busy: string | null; // e.g. "building sandbox image"
  errors: string[];
  // What the user has to do first: install Podman, or create its machine (POST /api/runtime/setup).
  needs: "install" | "machine" | null;
}

export interface ProviderStatus {
  name: string;
  type: ProviderType;
  baseURL?: string;
  apiKeySecret?: string;
  ready: boolean; // key present (or not needed)
  detail?: string; // e.g. how to sign in when not ready
  keyRequired: boolean; // false for local servers that need no key
  keySource: "secrets" | "env" | "login" | null; // where the key comes from; null = not connected
  fingerprint: string | null; // first 8 hex of sha256(key), when it is in Swan's secrets
  keyUpdatedAt: string | null;
}

/** A model a provider offers (currently listed for Copilot only). */
export interface ProviderModel {
  id: string; // use as persona model.id
  name: string;
  enabled: boolean; // false when the user's plan or org policy has not enabled it
  policyState?: string;
  vision: boolean;
  reasoningEfforts: Effort[];
  maxPromptTokens?: number;
  maxOutputTokens?: number;
  maxContextWindowTokens?: number;
}

// ---------- REST endpoints ----------
// All requests need header `x-ph-token: <token>` (the token is in <meta name="ph-token">).
// Bodies are JSON. Errors come back as { error: string } with a 4xx/5xx status.
//
// GET    /api/runtime                         -> RuntimeStatus
// POST   /api/runtime/rebuild                 -> RuntimeStatus   (rebuild sandbox image)
// POST   /api/runtime/retry                   -> RuntimeStatus   (check Podman again and bring the sandbox up)
// POST   /api/runtime/setup                   -> RuntimeStatus   (create and start the Podman machine)
// GET    /api/secrets/status                  -> { error: string | null } (why secrets.yaml cannot be read)
// GET    /api/providers                       -> ProviderStatus[]
// GET    /api/providers/:name/models          -> ProviderModel[] (copilot providers)
// GET    /api/personas                        -> PersonaSummary[]
// POST   /api/personas            {id,yaml}   -> PersonaSummary
// GET    /api/personas/:id/source             -> PersonaSource
// PUT    /api/personas/:id/source {yaml}      -> PersonaSummary
// DELETE /api/personas/:id                    -> { ok: true }  (also its conversation, memory and attachments)
// GET    /api/personas/:id/tools              -> ToolSummary[]  (built-in + skill tools; MCP tools appear once a session runs)
// GET    /api/personas/:id/files?path=/workspace/x -> { path, entries: FileEntry[] } (path inside sandbox)
// GET    /api/personas/:id/file?path=...      -> { path, content, truncated }
// GET    /api/skills                          -> SkillSummary[]
// GET    /api/connections                     -> ConnectionStatus[]
// PUT    /api/connections/:conn/credentials/:name CredentialUpsert -> ConnectionStatus (static; creates the connection)
// DELETE /api/connections/:conn/credentials/:name -> ConnectionStatus | { ok: true } (static)
// POST   /api/connections/:conn/:action       (login|renew|cancel|logout) -> ConnectionStatus (command)
// GET    /api/connections/migration           -> MigrationNote | null
// DELETE /api/connections/migration           -> { ok: true } (dismiss the note)
// GET    /api/sessions?personaId=             -> SessionSummary[] (newest first)
// POST   /api/sessions            {personaId, title?} -> SessionSummary
// GET    /api/sessions/:id                    -> { session: SessionSummary, items: ChatItem[] }
// GET    /api/sessions/:id/tools              -> ToolSummary[]
// POST   /api/sessions/:id/messages {text}    -> { ok: true }
// POST   /api/sessions/:id/interrupt          -> { ok: true }
// POST   /api/sessions/:id/approvals/:toolUseId ApprovalBody -> { ok: true }
// POST   /api/sessions/:id/stop               -> SessionSummary (removes container, keeps transcript)
// POST   /api/sessions/:id/agents/:agentId/stop -> { ok: true } (one sub-agent; "all" stops every one)
// DELETE /api/sessions/:id                    -> { ok: true }  (into the trash for 30 days)
// POST   /api/sessions/:id/restore            -> SessionSummary (undo a delete)
// PATCH  /api/sessions/:id {title?, archived?} -> SessionSummary
// GET    /api/egress?sessionId=&limit=200     -> EgressEvent[] (newest last)

export interface FileEntry {
  name: string;
  path: string; // sandbox path
  type: "file" | "dir";
  size: number;
}

// ---------- WebSocket ----------
// Connect to /api/ws?token=<token>. Global events (personas, credentials, runtime,
// sessions list, egress) are always sent. Item-level events are sent only for
// sessions the client subscribed to.

export type ClientMessage =
  | { type: "subscribe"; sessionId: string; have?: string } // have: the rev of the transcript the client holds
  | { type: "unsubscribe"; sessionId: string };

export type ServerEvent =
  | { type: "hello"; runtime: RuntimeStatus; version?: string } // the server's version (not before 0.7.1)
  | { type: "runtime.status"; runtime: RuntimeStatus }
  | { type: "personas.updated"; personas: PersonaSummary[] }
  | { type: "connections.updated"; connections: ConnectionStatus[]; changed: string[] } // changed: credential refs
  | { type: "session.updated"; session: SessionSummary }
  | { type: "session.deleted"; sessionId: string }
  | { type: "session.snapshot"; session: SessionSummary; items: ChatItem[]; rev?: string; live?: Record<string, LiveOutput> } // reply to subscribe; rev: the items' fingerprint; live: output so far of commands still running, by item id
  | { type: "session.unchanged"; session: SessionSummary; live?: Record<string, LiveOutput> } // reply to subscribe when the client's transcript (have) is current
  | { type: "item.output"; sessionId: string; itemId: string; text: string; dropped: number } // a running command's new output (append); dropped: characters cut from the start so far
  | { type: "item.added"; sessionId: string; item: ChatItem }
  | { type: "item.updated"; sessionId: string; item: ChatItem } // full replacement
  | { type: "item.delta"; sessionId: string; itemId: string; delta: string } // append to text
  | { type: "egress"; event: EgressEvent }
  | { type: "approvals.updated"; approvals: PendingApproval[] } // every waiting call, all personas
  | { type: "providers.updated"; providers: ProviderStatus[] } // a model-provider key changed
  | { type: "secrets.status"; error: string | null } // secrets.yaml / secrets.env cannot be read (null: fine again)
  | { type: "usage.updated"; personaId: string }
  | { type: "memory.updated"; personaId: string }
  | { type: "tracker.updated"; personaId: string }
  | { type: "triggers.updated"; personaId: string }
  | { type: "changes.updated"; sessionId: string }
  | { type: "playbooks.updated"; personaId: string }
  | { type: "run.updated"; run: RunSummary }
  | { type: "run.step"; runId: string } // the run's page should reload its detail
  | { type: "run.notified"; runId: string; personaId: string; playbook: string; text: string; title?: string; failed?: boolean } // notify(), or the run ended (failed: it didn't finish)
  | { type: "suggestions.updated"; suggestions: Suggestion[]; added?: Suggestion[] };

// ---------- Attachments ----------
// POST /api/sessions/:id/attachments {name, mediaType, data (base64)} -> AttachmentMeta  (max 20 MB)
// POST /api/sessions/:id/messages {text, attachments?: string[] (ids), mode?: "steer" | "next"}
//   While the agent works: steer = read before its next step (Enter), next = a turn of its own once
//   this one ends (Tab). Until read it is in SessionSummary.pending:
// PATCH  /api/sessions/:id/queue/:qid {text}  -> SessionSummary (409 once read)
// DELETE /api/sessions/:id/queue/:qid         -> SessionSummary (409 once read)
// Images go to the model as images, PDFs as documents; every attachment is also copied into the
// sandbox at sandboxPath so tools can use it.

export interface AttachmentMeta {
  id: string;
  name: string;
  mediaType: string;
  size: number; // bytes
  kind: "image" | "pdf" | "file";
  sandboxPath: string; // e.g. /home/agent/attachments/report.pdf
}

// GET /api/personas/:id/attachments -> PersonaAttachment[] (newest first, every conversation of the persona)
// GET /api/sessions/:id/attachments/:attId/file?token=… -> the bytes (images and PDFs inline, anything else as a download)

export interface PersonaAttachment extends AttachmentMeta {
  sessionId: string;
  itemId: string; // the user message it was sent with
  ts: string;
}

// ---------- Swan additions ----------
// One ongoing conversation per persona. A conversation is a session the server picks or creates;
// the UI addresses it by persona and never lists sessions.
//
// GET    /api/personas/:id/conversation        -> { session: SessionSummary, items: ChatItem[] } (creates if absent)
// GET    /api/personas/:id/commands            -> SlashCommand[]
// GET    /api/personas/:id/config              -> PersonaConfigView
// PUT    /api/personas/:id/config  PersonaConfigView -> SaveResult (writes the YAML, keeps comments)
// PUT    /api/personas/:id/model   {provider, id, effort?} -> PersonaSummary (composer selectors; next turn)
// GET    /api/approvals                        -> PendingApproval[]
// DELETE /api/sessions/:id/allowances          -> SessionSummary (reset all)
// DELETE /api/sessions/:id/allowances/:rule    -> SessionSummary (rule URL-encoded)
// GET    /api/models                           -> ModelOption[] (every provider's selectable models)
// Messages starting with "/" are commands: /dream, /stop, /usage (UI only), /<skill> [text].
//
// Memory (persona-private):
// GET    /api/personas/:id/memory?query=&type=&status=  -> MemoryRecord[]
// POST   /api/personas/:id/memory     {content, type, pinned?}       -> MemoryRecord
// PUT    /api/personas/:id/memory/:recordId {content?, type?}        -> MemoryRecord (new version)
// POST   /api/personas/:id/memory/:recordId/:action  (pin|unpin|archive|forget) -> MemoryRecord
// GET    /api/personas/:id/memory-history  -> MemoryChange[] (newest first)
// GET    /api/personas/:id/checkpoint?sessionId= -> Checkpoint | null (latest committed, of that conversation when given)
//
// Usage:
// GET    /api/usage?personaId=&period=today|all -> UsageReport
// GET    /api/providers/:name/allowance          -> ProviderAllowance

export interface SlashCommand {
  name: string; // without the slash
  description: string;
  source: "swan" | "skill";
}

export interface PendingApproval {
  sessionId: string;
  personaId: string;
  toolUseId: string;
  name: string;
  inputPreview: string;
  rule: string;
  since: string;
}

export interface ModelOption {
  provider: string;
  providerType: ProviderType;
  id: string;
  label: string;
  efforts: Effort[]; // empty when the model takes no effort setting
  preview?: boolean; // e.g. GitHub Copilot
  ready: boolean; // provider has credentials
}

export interface PersonaConfigView {
  name: string;
  description: string;
  instructions: string;
  folders: { path: string; mount?: string; mode: FolderMode }[];
  networkAllow: string[]; // hostnames, *.domain, or host:port (always tunnelled)
  networkInternal: string[]; // the same forms, on the company network (private addresses allowed)
  networkOtherCredentials: string[]; // credential hosts where requests may carry credentials not from Swan
  connections: Record<string, PersonaConnection>;
  permissions: { default: PermissionMode; allow: string[]; ask: string[]; deny: string[] };
  skills: string[];
  mcpServers: Record<string, unknown>; // raw YAML objects, edited as JSON
  memory: { autoBrief: boolean; briefTokens: number; autoDream?: boolean }; // autoDream absent from servers before 0.2.11
  subagents: SubagentsConfig;
  schedules?: ScheduleView[]; // absent from servers before 0.2.1
  watchers?: WatcherView[];
  unattended?: UnattendedView;
}

export interface ScheduleView {
  name: string;
  at?: string; // "09:00", with optional days
  days?: string[]; // mon..sun
  every?: string; // "1h"
  once?: string; // "2026-11-03 17:00", local: a reminder; one of at, every, once
  prompt: string;
}

export interface WatcherView {
  name: string;
  every: string;
  get?: string; // either get or run
  run?: string[];
  forEach?: { tracker: { kind?: string; status?: TrackStatus[] } };
  items?: string;
  id?: string;
  changed?: string;
  skip?: Record<string, string | number | boolean>;
  prompt: string;
}

export interface UnattendedView {
  allow: string[];
  credentials: Record<string, string[]>;
  maxTurnsPerDay: number;
}

export interface SubagentsConfig {
  agents: { name: string; model: string }[]; // model: "provider/id" or "auto"
  maxBackground: number;
  maxTurns: number;
}

export interface SaveResult {
  persona: PersonaSummary;
  appliedNow: string[]; // e.g. "permissions", "network allowlist"
  nextStart: string[]; // e.g. "folders" (next container start)
  notes?: string[]; // adjustments the server made, in plain words
}

export type MemoryType = "preference" | "decision" | "observation" | "procedure" | "episode";
export type MemoryOrigin = "user" | "observation" | "inference";
export type MemoryStatus = "active" | "tentative" | "archived" | "forgotten";

export interface MemoryRecord {
  id: string;
  version: number;
  type: MemoryType;
  content: string;
  origin: MemoryOrigin;
  status: MemoryStatus;
  pinned: boolean;
  sources: string[]; // chat item ids or "user"
  createdAt: string;
  updatedAt: string;
  checkedAt?: string; // when /dream last reread the events it came from
}

export interface MemoryChange {
  id: string;
  ts: string;
  recordId: string;
  action: "added" | "edited" | "pinned" | "unpinned" | "archived" | "forgotten" | "merged" | "dream";
  summary: string;
  by: "user" | "agent" | "dream";
  before?: string;
  after?: string;
}

export interface Checkpoint {
  sessionId?: string; // its conversation; absent on checkpoints from before a persona had several
  epoch: number;
  createdAt: string;
  objective: string;
  constraints: string[];
  decisions: string[];
  completed: string[];
  failures: string[];
  openQuestions: string[];
  nextAction: string;
  sources: string[]; // chat item ids
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number | null; // null = cost unavailable for some requests
  credits: number | null; // Copilot AI credits, when reported
  requests: number;
}

export interface UsageReport {
  personaId: string;
  period: "today" | "all";
  total: UsageTotals;
  byPurpose: Record<string, UsageTotals>; // foreground, checkpoint, dream
  context: { usedTokens: number; limitTokens: number; estimated: boolean; epoch: number } | null;
  updatedAt: string;
}

export interface ProviderAllowance {
  provider: string;
  available: boolean;
  detail: string; // "Unavailable for this connection" when not reported
  usagePage?: string;
  observedAt: string;
  quotas?: QuotaReading[]; // what the provider last reported about the account's allowance
}

/** One allowance the provider reported (Copilot: premium requests, AI credits). */
export interface QuotaReading {
  id: string; // the provider's quota id
  label: string; // "Premium requests"
  unit: "requests" | "ai_credits" | "tokens" | "unknown";
  used?: number;
  limit?: number; // absent when unlimited or not reported
  remainingPercent?: number;
  unlimited?: boolean;
  exhausted?: boolean;
  resetsAt?: string; // ISO time
  resetEstimated?: boolean;
  observedAt: string;
}

// ---------- Launcher ----------
// When a launcher (the desktop app) starts the server with an IPC channel, the server reports
// over it and shuts down when the channel closes.

export type LauncherMessage =
  | { type: "ready"; url: string; port: number; proxyPort: number; home: string; version: string }
  | { type: "home-in-use"; home: string; url: string | null; pid: number | null }
  | { type: "fatal"; message: string };

// ---------- sharing personas ----------

// GET  /api/personas/:id/export?skills=a,b&token=…  -> the share file (YAML), as a download
// POST /api/personas/import/preview {text}          -> PersonaImportPreview (saves nothing)
// POST /api/personas/import {text, choices}         -> PersonaImportResult

/** What importing a persona file would add, for the review screen. */
export interface PersonaImportPreview {
  id: string; // free id suggested from the file's
  name: string;
  description: string;
  folders: { path: string; mount?: string; mode: FolderMode }[]; // the exporter's paths: map each to one here, or none
  access: {
    networkAllow: string[];
    networkInternal: string[];
    otherCredentials: string[];
    permissions: { default: PermissionMode; allow: string[]; ask: string[]; deny: string[] };
    allowsAllCommands: boolean;
    credentialRules: { connection: string; credential: string; api: string; allow: string[]; ask: string[]; deny: string[] }[];
    mcpServers: { name: string; kind: "stdio" | "http"; target: string }[];
    image: string | null;
    tools: { packages: string[]; install: string | null } | null; // built into the image, as root; only with acceptTools
    envNames: string[];
  };
  connections: { name: string; type: "static" | "command"; status: "new" | "same" | "different"; hosts: string[]; command?: string[] }[];
  skills: { name: string; files: number; exists: boolean }[];
  skillsNotIncluded: string[]; // the persona uses them, the file does not carry them, and this Mac lacks them
  needs: { values: string[]; commands: string[]; sandboxTools: boolean };
}

export interface PersonaImportChoices {
  id: string;
  name: string;
  folders: (string | null)[]; // a path on this Mac for each of the preview's folders, or null to leave it out
  commandConnections: string[]; // new sign-in tools the user agreed to run on this Mac
  skills: string[]; // skills from the file to add
  acceptTools?: boolean; // keep the persona's sandbox.tools; left out otherwise
}

export interface PersonaImportResult {
  persona: PersonaSummary;
  connectionsAdded: string[];
  skillsAdded: string[];
}

// ---------- Tracker and triggers ----------

export type TrackStatus = "in_progress" | "waiting" | "done" | "dropped";

export interface TrackerItem {
  url: string; // identifies the item
  title: string;
  kind: string; // mr, ticket, doc, deploy, or anything
  status: TrackStatus;
  note?: string;
  created: string;
  updated: string;
  itemId?: string; // the conversation item where it was registered
  history: { at: string; status: TrackStatus; by: "agent" | "user" }[];
}

export interface TriggerStatus {
  name: string;
  type: "schedule" | "watcher";
  summary: string; // "Weekdays at 09:00", "Every 5 min · watching 2 MRs"
  lastRun: string | null;
  nextRun: string | null;
  lastError: string | null;
  failures: number;
  firedToday: number;
}

export interface TriggersInfo {
  paused: boolean;
  triggers: TriggerStatus[];
  turnsToday: number;
  maxTurnsPerDay: number;
}

export interface WatcherTestResult {
  checked: number; // requests made (one per tracked item for forEach)
  items: number; // items found in the responses
  matching: { label: string; text: string }[]; // what a real run would send (first 10)
  errors: string[];
}

// ---------- What the agent changed ----------

export interface ChangeLine {
  kind: "add" | "del" | "ctx";
  old?: number;
  new?: number;
  text: string;
}

export interface ChangedFile {
  path: string;
  oldPath?: string;
  status: "modified" | "added" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  binary: boolean;
  truncated: boolean; // too long to show whole; the counts are still whole
  hunks: { header: string; lines: ChangeLine[] }[];
}

/** A diff the agent put in the Changes pane. */
export interface DiffSummary {
  id: string;
  title: string;
  command: string; // what printed it, in the sandbox
  cwd?: string; // where it ran, in the sandbox: file paths are relative to it or to a folder above it
  ts: string;
  fileCount: number;
  additions: number;
  deletions: number;
}

export interface DiffView extends Omit<DiffSummary, "fileCount"> {
  files: ChangedFile[];
}

// ---------- File history (snapshots), Keep / Undo, rewind ----------
// Before the agent's first change to a file after a user message, Swan keeps a copy of the file
// (only files in the persona's writable folders, only the ones touched). The Changes pane diffs the
// files against those copies; Undo writes a copy back, refused when the file changed since it was shown.
//
// GET  /api/sessions/:id/changes?scope=turn|conversation -> TrackedChanges
// POST /api/sessions/:id/changes/keep {path, hunk?: number, all?: boolean}
// POST /api/sessions/:id/changes/undo {path?: string, hash?: string, hunk?: number, files?: {path, hash}[]} -> UndoResult
//   (409 with a message when the file changed since `hash`)
// GET  /api/sessions/:id/rewind/:itemId -> RewindInfo
// POST /api/sessions/:id/rewind {itemId, mode, overwriteEdits?} -> RewindResult (files edited since the agent left them are kept unless overwriteEdits)
// POST /api/sessions/:id/fork {before?: itemId} -> SessionSummary (& RewindResult.text as `draft`)

export type ChangesScope = "turn" | "conversation";

export interface TrackedHunk {
  header: string;
  lines: ChangeLine[];
  kept: boolean;
}
export interface TrackedFile {
  path: string; // as the agent sees it, e.g. /workspace/api/config/pool.ts
  status: "modified" | "added" | "deleted";
  additions: number;
  deletions: number;
  binary: boolean; // or too large to diff: only the whole file can be undone
  hunks: TrackedHunk[];
  hash: string; // of the file as shown; Undo refuses when the file no longer matches
  kept: boolean; // the whole file was kept as it is now
  restorable: boolean; // false when a command changed it and Swan had no copy to go back to
}
export interface TrackedChanges {
  scope: ChangesScope;
  since?: string; // ts of the user message the scope starts at
  files: TrackedFile[];
  commands: number; // commands the agent ran in that span (their effects outside these files can't be undone)
  partial: boolean; // a folder was too large to watch in full for changes made by commands
}
export interface UndoResult {
  undone: string[];
  refused: { path: string; reason: string }[];
}

export type RewindMode = "both" | "conversation" | "files";
export interface RewindInfo {
  itemId: string;
  files: number; // files changed after the message
  commands: number; // commands run after it
  lost: number; // files a command changed that can't be restored
  edited: string[]; // files changed after the agent's last turn left them (by you, or another program): kept unless you choose to overwrite
  canRewindConversation: boolean; // false for messages from before Swan kept the context's place
}
export interface RewindResult {
  text: string; // the rewound message, to edit in the box
  attachments?: AttachmentMeta[];
  mentions?: Mention[];
  restored: string[];
  lost: string[];
  kept?: string[]; // edited since the agent left them, so left as they are
}

// ---------- @-mentions ----------
// GET /api/personas/:id/mentions?q= -> MentionCandidate[] (files and folders of the persona's folders, fuzzy)
// Sent with a message as `mentions`: a file goes as its path, with its contents when it is a text
// file of at most MENTION_INLINE_BYTES; a folder as its path; a conversation as a reference the agent
// opens with history_read.

export const MENTION_INLINE_BYTES = 32_000;
export interface Mention {
  kind: "file" | "folder" | "conversation";
  path?: string; // sandbox path for a file or folder
  id?: string; // conversation id
  label: string;
}
export interface MentionCandidate extends Mention {
  score: number;
  detail?: string; // a conversation's persona and date
}

// ---------- Narrowing an ask rule (Keep) ----------
// POST /api/personas/:id/permissions/shadowed {rules: string[]} -> ShadowedRule[]
// A kept allow rule still asks when a broader ask rule matches it (ask beats allow).
export interface ShadowedRule {
  rule: string; // the kept allow rule
  ask: string; // the ask rule that still asks first
  // Removing `ask` and moving these allow rules (which it also overrode) to ask changes nothing else.
  // Null when narrowing would allow more than the kept rule (the default for anything not listed is allow).
  narrow: { removeAsk: string; moveToAsk: string[]; defaultMode: PermissionMode } | null;
}
export * from "./fuzzy.js";

// ---------- Playbooks ----------
// A playbook is a TypeScript file whose control flow Swan runs in an isolated engine; commands and
// agent steps go through the persona's sandbox and rules (docs/design/playbooks.md).
//
// GET    /api/playbooks?personaId=                 -> PlaybookSummary[]
// GET    /api/personas/:id/playbooks/:name         -> PlaybookSource
// PUT    /api/personas/:id/playbooks/:name {source} -> PlaybookSummary (saves into the persona's folder; that is the approval)
// DELETE /api/personas/:id/playbooks/:name         -> { ok: true }
// POST   /api/personas/:id/playbooks/:name/approve {hash} -> PlaybookSummary (a version changed outside Swan, or from a repo)
// POST   /api/personas/:id/playbooks/:name/run {inputs, sessionId?} -> RunSummary
// GET    /api/runs?personaId=&all=1                -> RunSummary[] (live runs, and finished ones when all)
// GET    /api/runs/:id                             -> RunDetail
// POST   /api/runs/:id/:action                     (pause|resume|stop|wake) -> RunSummary
// PUT    /api/runs/:id/state {state}               -> RunDetail (recorded as an edit)
// GET    /api/suggestions                          -> Suggestion[] (open ones)
// POST   /api/suggestions/:id {action, comment?}   -> Suggestion (the answer; the run reads it with decisions())

export type PlaybookTrust =
  | "approved" // this exact version was saved or approved in Swan
  | "changed" // the file changed outside Swan: it doesn't run until approved
  | "new"; // a repo playbook (or version) Swan hasn't seen approved

export interface PlaybookInput {
  name: string;
  type: string; // the compact spec: "string", "number", "string[]", "a|b|c"…
  default?: unknown;
  optional: boolean;
}

export interface PlaybookSummary {
  personaId: string;
  name: string;
  description: string;
  source: "persona" | "repo"; // the persona's folder, or a project repo (<folder>/.swan/playbooks)
  path: string; // on the host
  hash: string; // of the file now
  trust: PlaybookTrust;
  approvedHash?: string; // the version that may run, when the file differs
  inputs: PlaybookInput[];
  on: string[]; // "schedule nightly", "watcher open-mrs": what starts it besides you
  errors: string[]; // the file can't be read as a playbook
  goal?: { from: string }; // it can be started from the Goals screen; what is typed there goes to this input
  whenAway: "deny" | "proceed";
}

export interface PlaybookSource {
  summary: PlaybookSummary;
  source: string; // the file now
  approved?: string; // the approved version's text when it differs (for the diff)
}

export type RunStatus =
  | "queued" // waiting for another run with the same concurrency key
  | "running"
  | "sleeping" // a durable wait: wakeAt
  | "waiting" // for the user: an approval
  | "paused" // by the user, or on an error that is probably temporary (pausedReason)
  | "done"
  | "failed"
  | "stopped";

export const RUN_LIVE: RunStatus[] = ["queued", "running", "sleeping", "waiting", "paused"];

export interface RunOrigin {
  kind: "hand" | "agent" | "schedule" | "watcher" | "playbook";
  label: string; // "you", "schedule nightly", "conversation Fix the build"
  sessionId?: string; // the conversation that started it; it reports back there
  parentRunId?: string;
}

export interface RunSummary {
  id: string;
  personaId: string;
  playbook: string; // name; for a schedule's or watcher's turn, its label
  kind: "playbook" | "turn"; // turn: a schedule's or watcher's agent turn, shown as a run
  key?: string; // a short identifying input ("PROJ-1432"), for the list
  inputs: Record<string, unknown>;
  hash: string; // the version it runs
  version: number; // 1 for the first version of the playbook Swan saw, counting up
  status: RunStatus;
  statusDetail?: string; // the current step, why it paused or failed, how it ended
  origin: RunOrigin;
  sessionId: string; // the hidden session that hosts its commands, approvals and agent steps
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  wakeAt?: string;
  iterations: number; // checkpoints reached
  turnsUsed: number; // agent turns, all steps
  usdWeek: number | null; // model spend over the last 7 days (null: some of it has no price)
  usdTotal: number | null;
  creditsTotal?: number; // Copilot AI credits, when it reported any
  limits: RunLimits;
  lastSuggestion?: string;
  result?: unknown; // what the body returned, or end()'s reason
  concurrencyKey?: string; // meta.concurrency.key with the inputs filled in
  goal?: GoalState; // meta.goal: it is listed on the Goals screen
  need?: RunNeed; // it can't go on without the user
  waitingOn?: { what: string; since: string }; // waiting(): on a pipeline, a reviewer
  checks?: RunChecks; // of the agent step it is in, or was in last
  skipChecks?: string[]; // the user said to go on without these, for the rest of the run
}

// ---------- Goals ----------
// A goal is a playbook run whose meta has `goal` (docs/design/goals.md). Its stages belong to the goal:
// the playbook names the ones its code runs, the agent sets the rest.

export type GoalStageStatus = "todo" | "current" | "done" | "skipped";
export interface GoalStage {
  name: string;
  status: GoalStageStatus;
  code?: boolean; // named by the playbook, whose code runs it: the agent and the user can't change it
}
export interface GoalState {
  title: string;
  link?: { label: string; url: string }; // the merge request, once there is one
  stages: GoalStage[];
  slot: number; // where the agent's stages go: after this many of the playbook's
  checkout?: { path: string; branch: string; kept?: boolean }; // in the sandbox; kept: it has changes that aren't committed, so it is still there after the goal ended
}

/** What a run waits for the user with. */
export interface RunNeed {
  id: string; // a reply names it, so an answer never reaches a later question
  kind: "ask" | "question" | "stuck" | "approval" | "paused"; // ask(); the agent's own question; out of tries; a command; an error
  what: string;
  detail?: string; // markdown
  options?: string[];
  tool?: string; // approval: what it wants to use; the card is in the run's session
  action?: string; // paused: what its button says ("Try again", "Go on"), else Resume
  since: string;
}

export interface RunChecks {
  try: number;
  tries: number;
  list: { name: string; status: "todo" | "running" | "passed" | "failed" | "skipped"; failures: number; durationMs?: number; output?: string }[];
}

/** How long runs waited for the user, by what they asked for. */
export interface GoalWaits {
  days: number;
  totalMs: number;
  rows: { what: string; kind: RunNeed["kind"]; command?: boolean; times: number; typicalMs: number; totalMs: number }[];
}

export interface RunLimits {
  timeMs: number;
  iterations: number;
  turns: number;
  usd?: number;
  usdPerWeek?: number;
  credits?: number; // Copilot AI credits
}

export type RunStepKind = "run" | "agent" | "ask" | "comment" | "stage" | "approve" | "notify" | "suggest" | "decisions" | "sleep" | "checkpoint" | "end" | "playbook" | "log" | "error";

export interface RunStep {
  id: string;
  kind: RunStepKind;
  label: string; // the command, the agent's prompt (first line), the question…
  detail?: string; // output (folded in the UI), the agent's result, the reason
  status: "running" | "done" | "error" | "waiting";
  at: string;
  durationMs?: number;
  itemId?: string; // the host session's item (a command line, an agent card)
}

export interface RunIteration {
  n: number; // 0: before the first checkpoint
  startedAt: string;
  endedAt?: string;
  summary: string; // checkpoint(summary), or what happened: "Nothing changed", "suggested closing"
  steps: RunStep[];
}

export interface RunDetail {
  run: RunSummary;
  iterations: RunIteration[]; // newest last; long runs keep the latest 200
  state: Record<string, unknown> | null;
  stateEdits: { at: string; by: "user" }[];
  items: ChatItem[]; // the host session's items: command lines, approvals, agent cards
  approvals: PendingApproval[];
}

export interface Suggestion {
  id: string;
  runId: string;
  personaId: string;
  playbook: string;
  key: string; // the same key isn't suggested twice by one run
  kind: string;
  title: string;
  detail?: string;
  actions: { id: string; label: string }[];
  createdAt: string;
  answer?: { action: string; comment?: string; at: string }; // set once answered; the run reads it with decisions()
}

export interface Decision {
  suggestion: string; // id
  key: string;
  kind: string;
  title: string;
  action: string;
  comment?: string; // what the user wrote with it (the card asks for one on "dismiss")
  at: string;
}
