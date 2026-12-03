import type {
  ChangesScope,
  GoalWaits,
  Mention,
  MentionCandidate,
  RewindInfo,
  RewindMode,
  RewindResult,
  ShadowedRule,
  TrackedChanges,
  UndoResult,
  ApprovalBody,
  AttachmentMeta,
  PersonaAttachment,
  ChatItem,
  Checkpoint,
  Effort,
  MemoryChange,
  MemoryRecord,
  MemoryType,
  ModelOption,
  PendingApproval,
  PersonaConfigView,
  PersonaImportChoices,
  PersonaImportPreview,
  PersonaImportResult,
  DiffSummary,
  DiffView,
  TrackerItem,
  TrackStatus,
  TriggersInfo,
  WatcherTestResult,
  ProviderAllowance,
  SaveResult,
  SlashCommand,
  UsageReport,
  ConnectionStatus,
  CredentialUpsert,
  MigrationNote,
  RuleOrderNote,
  EgressEvent,
  FileEntry,
  PersonaSource,
  PersonaSummary,
  ProviderStatus,
  RuntimeStatus,
  SessionSummary,
  SkillSummary,
  ToolSummary, PersonaOutsideChange, PlaybookSource, PlaybookSummary, RunDetail, RunSummary, Suggestion } from "@ph/shared";

// Matches the un-substituted placeholder without spelling it out, so a server that
// rewrites the placeholder in served files can never rewrite this check.
const PLACEHOLDER_RE = /^__[A-Z_]+__$/;

function metaFrom(doc: Document, name: string): string | null {
  const value = doc.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content?.trim() ?? "";
  if (!value || PLACEHOLDER_RE.test(value)) return null;
  return value;
}

const tokenFromDocument = (doc: Document) => metaFrom(doc, "ph-token");

/** A value the app filled into the page (ph-token, ph-ws); null when it is still the placeholder. */
export const pageMeta = (name: string) => metaFrom(document, name);

/** The SSH host of a remote Swan the app connected to; null when the server runs on this Mac. */
export const remoteHost = () => pageMeta("ph-server");

/** This app's own version. */
export const appVersion = () => pageMeta("ph-version");

/** Where the server's folders and commands are: "this Mac" or the remote host. */
export const serverMachine = () => remoteHost() ?? "this Mac";

export function readToken(): string | null {
  return tokenFromDocument(document);
}

/** Re-fetch index.html and check whether a token is available now (dev: server just started). */
export async function probeToken(): Promise<string | null> {
  try {
    const res = await fetch(window.location.pathname || "/", { cache: "no-store" });
    if (!res.ok) return null;
    const html = await res.text();
    return tokenFromDocument(new DOMParser().parseFromString(html, "text/html"));
  } catch {
    return null;
  }
}

export class ApiError extends Error {
  readonly status: number;
  /** True when the server could not be reached at all (network error or proxy failure). */
  readonly unreachable: boolean;
  constructor(message: string, status: number, unreachable: boolean) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.unreachable = unreachable;
  }
}

export type ApiHealth = "ok" | "unreachable" | "unauthorized";

let apiToken = "";
let healthListener: (h: ApiHealth) => void = () => {};

export function configureApi(token: string, onHealth: (h: ApiHealth) => void): void {
  apiToken = token;
  healthListener = onHealth;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { "x-ph-token": apiToken, accept: "application/json" };
  const init: RequestInit = { method, headers, cache: "no-store" };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    healthListener("unreachable");
    throw new ApiError("Cannot reach the harness server", 0, true);
  }
  const text = await res.text().catch(() => "");
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
  }
  if (!res.ok) {
    const serverMsg =
      data && typeof data === "object" && "error" in data && typeof (data as { error: unknown }).error === "string"
        ? (data as { error: string }).error
        : null;
    // The Vite dev proxy answers 5xx with an empty/non-JSON body when the backend is down.
    const unreachable = !serverMsg && res.status >= 500;
    if (unreachable) healthListener("unreachable");
    else if (res.status === 401 || res.status === 403) healthListener("unauthorized");
    else healthListener("ok");
    throw new ApiError(
      serverMsg ?? (unreachable ? "Cannot reach the harness server" : `${method} ${path} failed (HTTP ${res.status})`),
      res.status,
      unreachable,
    );
  }
  healthListener("ok");
  return data as T;
}

const enc = encodeURIComponent;

export interface FileList {
  path: string;
  entries: FileEntry[];
}
export interface FileContent {
  path: string;
  content: string;
  truncated: boolean;
}
export interface Ok {
  ok: true;
}
export type ConnectionAction = "login" | "renew" | "cancel" | "logout";

export const api = {
  runtime: () => request<RuntimeStatus>("GET", "/api/runtime"),
  rebuildRuntime: () => request<RuntimeStatus>("POST", "/api/runtime/rebuild"),
  retryRuntime: () => request<RuntimeStatus>("POST", "/api/runtime/retry"),
  setupRuntime: () => request<RuntimeStatus>("POST", "/api/runtime/setup"),
  providers: () => request<ProviderStatus[]>("GET", "/api/providers"),

  personas: () => request<PersonaSummary[]>("GET", "/api/personas"),
  secretsStatus: () => request<{ error: string | null }>("GET", "/api/secrets/status"),
  createPersona: (id: string, yaml: string) => request<PersonaSummary>("POST", "/api/personas", { id, yaml }),
  personaSource: (id: string) => request<PersonaSource>("GET", `/api/personas/${enc(id)}/source`),
  personaOutsideChange: (id: string) => request<PersonaOutsideChange | null>("GET", `/api/personas/${enc(id)}/outside-change`),
  settlePersonaChange: (id: string, action: "accept" | "discard", hash?: string) => request<PersonaSummary>("POST", `/api/personas/${enc(id)}/outside-change`, { action, ...(hash ? { hash } : {}) }),
  savePersonaSource: (id: string, yaml: string) =>
    request<PersonaSummary>("PUT", `/api/personas/${enc(id)}/source`, { yaml }),
  deletePersona: (id: string) => request<Ok>("DELETE", `/api/personas/${enc(id)}`),
  previewImport: (text: string) => request<PersonaImportPreview>("POST", "/api/personas/import/preview", { text }),
  importPersona: (text: string, choices: PersonaImportChoices) => request<PersonaImportResult>("POST", "/api/personas/import", { text, choices }),
  diffs: (sessionId: string) => request<DiffSummary[]>("GET", `/api/sessions/${enc(sessionId)}/diffs`),
  diff: (sessionId: string, id: string) => request<DiffView>("GET", `/api/sessions/${enc(sessionId)}/diffs/${enc(id)}`),
  renameSession: (id: string, title: string) => request<SessionSummary>("PATCH", `/api/sessions/${enc(id)}`, { title }),
  archiveSession: (id: string, archived: boolean) => request<SessionSummary>("PATCH", `/api/sessions/${enc(id)}`, { archived }),
  restoreSession: (id: string) => request<SessionSummary>("POST", `/api/sessions/${enc(id)}/restore`),
  editQueued: (id: string, qid: string, text: string) => request<SessionSummary>("PATCH", `/api/sessions/${enc(id)}/queue/${enc(qid)}`, { text }),
  removeQueued: (id: string, qid: string) => request<SessionSummary>("DELETE", `/api/sessions/${enc(id)}/queue/${enc(qid)}`),
  forkSession: (id: string, before?: string) =>
    request<SessionSummary & { draft?: { text: string; mentions: Mention[] } }>("POST", `/api/sessions/${enc(id)}/fork`, before ? { before } : undefined),
  tracker: (personaId: string) => request<TrackerItem[]>("GET", `/api/personas/${enc(personaId)}/tracker`),
  track: (personaId: string, item: { url: string; title?: string; kind?: string; status?: TrackStatus; note?: string }) =>
    request<TrackerItem>("POST", `/api/personas/${enc(personaId)}/tracker`, item),
  untrack: (personaId: string, url: string) => request<{ removed: boolean }>("DELETE", `/api/personas/${enc(personaId)}/tracker?url=${encodeURIComponent(url)}`),
  playbooks: (personaId?: string) => request<PlaybookSummary[]>("GET", `/api/playbooks${personaId ? `?personaId=${enc(personaId)}` : ""}`),
  playbook: (personaId: string, name: string) => request<PlaybookSource>("GET", `/api/personas/${enc(personaId)}/playbooks/${enc(name)}`),
  savePlaybook: (personaId: string, name: string, source: string) => request<PlaybookSummary>("PUT", `/api/personas/${enc(personaId)}/playbooks/${enc(name)}`, { source }),
  deletePlaybook: (personaId: string, name: string) => request<Ok>("DELETE", `/api/personas/${enc(personaId)}/playbooks/${enc(name)}`),
  approvePlaybook: (personaId: string, name: string, hash: string) => request<PlaybookSummary>("POST", `/api/personas/${enc(personaId)}/playbooks/${enc(name)}/approve`, { hash }),
  runPlaybook: (personaId: string, name: string, inputs: Record<string, unknown>, sessionId?: string) =>
    request<RunSummary>("POST", `/api/personas/${enc(personaId)}/playbooks/${enc(name)}/run`, { inputs, ...(sessionId ? { sessionId } : {}) }),
  runs: (all = false) => request<RunSummary[]>("GET", `/api/runs${all ? "?all=1" : ""}`),
  run: (id: string) => request<RunDetail>("GET", `/api/runs/${enc(id)}`),
  controlRun: (id: string, action: "pause" | "resume" | "stop" | "wake") => request<RunSummary>("POST", `/api/runs/${enc(id)}/${action}`),
  runChanges: (id: string) => request<{ diff: DiffSummary | null }>("POST", `/api/runs/${enc(id)}/changes`),
  removeCheckout: (id: string) => request<RunSummary>("DELETE", `/api/runs/${enc(id)}/checkout`),
  editRunState: (id: string, state: Record<string, unknown>) => request<RunDetail>("PUT", `/api/runs/${enc(id)}/state`, { state }),
  replyToRun: (id: string, need: string, reply: { option?: string; comment?: string }) => request<RunSummary>("POST", `/api/runs/${enc(id)}/reply`, { need, ...reply }),
  commentOnRun: (id: string, text: string) => request<RunSummary>("POST", `/api/runs/${enc(id)}/comment`, { text }),
  setRunStages: (id: string, stages: string[]) => request<RunSummary>("PUT", `/api/runs/${enc(id)}/stages`, { stages }),
  goalWaits: (days: number) => request<GoalWaits>("GET", `/api/goals/waits?days=${days}`),
  suggestions: () => request<Suggestion[]>("GET", "/api/suggestions"),
  answerSuggestion: (id: string, action: string, comment?: string) => request<Suggestion>("POST", `/api/suggestions/${enc(id)}`, { action, comment }),
  triggers: (personaId: string) => request<TriggersInfo>("GET", `/api/personas/${enc(personaId)}/triggers`),
  pauseTriggers: (personaId: string, paused: boolean) => request<TriggersInfo>("POST", `/api/personas/${enc(personaId)}/triggers/pause`, { paused }),
  runTrigger: (personaId: string, name: string) => request<TriggersInfo>("POST", `/api/personas/${enc(personaId)}/triggers/${enc(name)}/run`),
  testWatcher: (personaId: string, name: string) => request<WatcherTestResult>("POST", `/api/personas/${enc(personaId)}/triggers/${enc(name)}/test`),
  personaTools: (id: string) => request<ToolSummary[]>("GET", `/api/personas/${enc(id)}/tools`),
  files: (id: string, path: string) =>
    request<FileList>("GET", `/api/personas/${enc(id)}/files?path=${enc(path)}`),
  file: (id: string, path: string) => request<FileContent>("GET", `/api/personas/${enc(id)}/file?path=${enc(path)}`),

  skills: () => request<SkillSummary[]>("GET", "/api/skills"),

  connections: () => request<ConnectionStatus[]>("GET", "/api/connections"),
  putCredential: (conn: string, name: string, body: CredentialUpsert) =>
    request<ConnectionStatus>("PUT", `/api/connections/${enc(conn)}/credentials/${enc(name)}`, body),
  deleteCredential: (conn: string, name: string) =>
    request<ConnectionStatus | Ok>("DELETE", `/api/connections/${enc(conn)}/credentials/${enc(name)}`),
  connectionAction: (conn: string, action: ConnectionAction) =>
    request<ConnectionStatus>("POST", `/api/connections/${enc(conn)}/${action}`),
  migrationNote: () => request<MigrationNote | null>("GET", "/api/connections/migration"),
  ruleOrderNote: () => request<RuleOrderNote | null>("GET", "/api/rule-order-note"),
  dismissRuleOrderNote: () => request<Ok>("DELETE", "/api/rule-order-note"),
  dismissMigrationNote: () => request<Ok>("DELETE", "/api/connections/migration"),
  setProviderKey: (name: string, value: string) => request<ProviderStatus>("PUT", `/api/providers/${enc(name)}/key`, { value }),
  removeProviderKey: (name: string) => request<Ok>("DELETE", `/api/providers/${enc(name)}/key`),

  sessions: (personaId?: string) =>
    request<SessionSummary[]>("GET", personaId ? `/api/sessions?personaId=${enc(personaId)}` : "/api/sessions"),
  createSession: (personaId: string, title?: string) =>
    request<SessionSummary>("POST", "/api/sessions", title ? { personaId, title } : { personaId }),
  session: (id: string) => request<{ session: SessionSummary; items: ChatItem[]; rev?: string }>("GET", `/api/sessions/${enc(id)}`),
  sessionTools: (id: string) => request<ToolSummary[]>("GET", `/api/sessions/${enc(id)}/tools`),
  /** mode "next" waits for the running turn to end; "steer" (the default) is read before the next step. */
  sendMessage: (id: string, text: string, attachments?: string[], mode?: "steer" | "next", mentions?: Mention[]) =>
    request<Ok>("POST", `/api/sessions/${enc(id)}/messages`, { text, ...(attachments?.length ? { attachments } : {}), ...(mode === "next" ? { mode } : {}), ...(mentions?.length ? { mentions } : {}) }),
  changes: (id: string, scope: ChangesScope) => request<TrackedChanges>("GET", `/api/sessions/${enc(id)}/changes?scope=${scope}`),
  keepChanges: (id: string, paths: string[], scope: ChangesScope, hunk?: number) => request<Ok>("POST", `/api/sessions/${enc(id)}/changes/keep`, { paths, scope, ...(hunk !== undefined ? { hunk } : {}) }),
  undoChanges: (id: string, files: { path: string; hash: string }[], scope: ChangesScope, hunk?: number) =>
    request<UndoResult>("POST", `/api/sessions/${enc(id)}/changes/undo`, { files, scope, ...(hunk !== undefined ? { hunk } : {}) }),
  rewindInfo: (id: string, itemId: string) => request<RewindInfo>("GET", `/api/sessions/${enc(id)}/rewind/${enc(itemId)}`),
  rewind: (id: string, itemId: string, mode: RewindMode, overwriteEdits = false) =>
    request<RewindResult>("POST", `/api/sessions/${enc(id)}/rewind`, { itemId, mode, ...(overwriteEdits ? { overwriteEdits: true } : {}) }),
  mentions: (personaId: string, q: string, sessionId?: string) =>
    request<MentionCandidate[]>("GET", `/api/personas/${enc(personaId)}/mentions?q=${encodeURIComponent(q)}${sessionId ? `&session=${enc(sessionId)}` : ""}`),
  shadowedRules: (personaId: string, rules: string[]) => request<ShadowedRule[]>("POST", `/api/personas/${enc(personaId)}/permissions/shadowed`, { rules }),
  interrupt: (id: string) => request<Ok>("POST", `/api/sessions/${enc(id)}/interrupt`),
  approve: (id: string, toolUseId: string, body: ApprovalBody) =>
    request<Ok>("POST", `/api/sessions/${enc(id)}/approvals/${enc(toolUseId)}`, body),
  stopSession: (id: string) => request<SessionSummary>("POST", `/api/sessions/${enc(id)}/stop`),
  /** agentId "all" stops every sub-agent of the session. */
  stopAgent: (id: string, agentId: string) => request<Ok>("POST", `/api/sessions/${enc(id)}/agents/${enc(agentId)}/stop`),
  deleteSession: (id: string) => request<Ok>("DELETE", `/api/sessions/${enc(id)}`),

  egress: (opts: { sessionId?: string; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (opts.sessionId) q.set("sessionId", opts.sessionId);
    q.set("limit", String(opts.limit ?? 200));
    return request<EgressEvent[]>("GET", `/api/egress?${q.toString()}`);
  },

  // ---------- Swan additions ----------
  conversation: (personaId: string) =>
    request<{ session: SessionSummary; items: ChatItem[]; rev?: string }>("GET", `/api/personas/${enc(personaId)}/conversation`),
  commands: (personaId: string) => request<SlashCommand[]>("GET", `/api/personas/${enc(personaId)}/commands`),
  config: (personaId: string) => request<PersonaConfigView>("GET", `/api/personas/${enc(personaId)}/config`),
  saveConfig: (personaId: string, view: PersonaConfigView) =>
    request<SaveResult>("PUT", `/api/personas/${enc(personaId)}/config`, view),
  setModel: (personaId: string, body: { provider: string; id: string; effort?: Effort }) =>
    request<PersonaSummary>("PUT", `/api/personas/${enc(personaId)}/model`, body),
  approvals: () => request<PendingApproval[]>("GET", "/api/approvals"),
  resetAllowances: (sessionId: string) => request<SessionSummary>("DELETE", `/api/sessions/${enc(sessionId)}/allowances`),
  removeAllowance: (sessionId: string, rule: string) =>
    request<SessionSummary>("DELETE", `/api/sessions/${enc(sessionId)}/allowances/${enc(rule)}`),
  models: () => request<ModelOption[]>("GET", "/api/models"),

  memory: (personaId: string, q: { query?: string; type?: string; status?: string } = {}) => {
    const p = new URLSearchParams();
    if (q.query) p.set("query", q.query);
    if (q.type) p.set("type", q.type);
    if (q.status) p.set("status", q.status);
    const qs = p.toString();
    return request<MemoryRecord[]>("GET", `/api/personas/${enc(personaId)}/memory${qs ? `?${qs}` : ""}`);
  },
  addMemory: (personaId: string, body: { content: string; type: MemoryType; pinned?: boolean }) =>
    request<MemoryRecord>("POST", `/api/personas/${enc(personaId)}/memory`, body),
  editMemory: (personaId: string, recordId: string, body: { content?: string; type?: MemoryType }) =>
    request<MemoryRecord>("PUT", `/api/personas/${enc(personaId)}/memory/${enc(recordId)}`, body),
  memoryAction: (personaId: string, recordId: string, action: "pin" | "unpin" | "archive" | "forget") =>
    request<MemoryRecord>("POST", `/api/personas/${enc(personaId)}/memory/${enc(recordId)}/${action}`),
  memoryHistory: (personaId: string) => request<MemoryChange[]>("GET", `/api/personas/${enc(personaId)}/memory-history`),
  checkpoint: (personaId: string, sessionId?: string) =>
    request<Checkpoint | null>("GET", `/api/personas/${enc(personaId)}/checkpoint${sessionId ? `?sessionId=${enc(sessionId)}` : ""}`),

  personaAttachments: (personaId: string) => request<PersonaAttachment[]>("GET", `/api/personas/${enc(personaId)}/attachments`),

  usage: (personaId: string, period: "today" | "all") =>
    request<UsageReport>("GET", `/api/usage?personaId=${enc(personaId)}&period=${period}`),
  allowance: (provider: string) => request<ProviderAllowance>("GET", `/api/providers/${enc(provider)}/allowance`),
};

/** Upload one attachment with progress (fetch cannot report upload progress). */
export function uploadAttachment(
  sessionId: string,
  body: { name: string; mediaType: string; data: string },
  onProgress: (fraction: number) => void,
): { promise: Promise<AttachmentMeta>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<AttachmentMeta>((resolve, reject) => {
    xhr.open("POST", `/api/sessions/${encodeURIComponent(sessionId)}/attachments`);
    xhr.setRequestHeader("x-ph-token", apiToken);
    xhr.setRequestHeader("content-type", "application/json");
    xhr.setRequestHeader("accept", "application/json");
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      let data: unknown = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* not JSON */
      }
      if (xhr.status >= 200 && xhr.status < 300 && data) resolve(data as AttachmentMeta);
      else {
        const msg =
          data && typeof data === "object" && "error" in data ? String((data as { error: unknown }).error) : `Upload failed (HTTP ${xhr.status})`;
        reject(new ApiError(msg, xhr.status, false));
      }
    };
    xhr.onerror = () => reject(new ApiError("Upload failed: cannot reach the Swan server", 0, true));
    xhr.onabort = () => reject(new ApiError("Upload cancelled", 0, false));
    xhr.send(JSON.stringify(body));
  });
  return { promise, abort: () => xhr.abort() };
}

/** Inline URL for an attachment's bytes (images and PDFs open inline; others download). */
export function attachmentFileUrl(sessionId: string, attachmentId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}/file?token=${encodeURIComponent(apiToken)}`;
}

/** The share file for a persona, as a download (an <a href> cannot send the token header). */
export function personaExportUrl(id: string, skills: string[]): string {
  return `/api/personas/${encodeURIComponent(id)}/export?skills=${encodeURIComponent(skills.join(","))}&token=${encodeURIComponent(apiToken)}`;
}
