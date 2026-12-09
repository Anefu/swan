import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { appendLive, dropLive, setLive } from "./live-output";
import { createReducerStore, useTrackedState, type ReducerStore } from "./tracked-store";
import { reuseItems } from "./transcript";
import type {
  Mention,
  RewindMode,
  RewindResult,
  ApprovalBody,
  AttachmentMeta,
  ChatItem,
  ConnectionStatus,
  CredentialRule,
  CredentialUpsert,
  Effort,
  EgressEvent,
  MigrationNote,
  RuleOrderNote,
  ModelChoice,
  ModelOption,
  PendingApproval,
  PersonaConfigView,
  PersonaSummary,
  ProviderStatus,
  RuntimeStatus,
  SaveResult,
  ServerEvent,
  SessionSummary,
  SkillSummary, PlaybookSummary, RunSummary, PasteSpan } from "@ph/shared";
import { RUN_LIVE } from "@ph/shared";
import { api, ApiError, configureApi, probeToken, readToken, uploadAttachment, type ApiHealth, type ConnectionAction } from "./api";
import { errorMessage, isMissingEndpoint, loadPref, newerRun, savePref } from "./util";
import { isEmptyConversation } from "./conversations";
import { EventSocket, wsUrl, type WsState } from "./ws";
import type { DraftQuote } from "./quote";

// ---------- State ----------

export type ServerState = "loading" | "ok" | "unreachable" | "unauthorized" | "no-token";
export type ToastKind = "info" | "success" | "warn" | "error";
/**
 * "overview" is the rail of cards; memory, usage, network and attachments open from it and lead back to it.
 * "settings" is the selected persona's settings; "swan" is Swan's own (providers, connections, sandbox).
 */
export type DockMode = "overview" | "settings" | "swan" | "memory" | "usage" | "network" | "attachments" | "import" | "tracker" | "triggers" | "changes" | "runs";
export const RAIL_MODES: readonly DockMode[] = ["overview", "memory", "usage", "network", "attachments", "tracker", "triggers", "runs"];
export const inRail = (mode: DockMode | null): boolean => !!mode && RAIL_MODES.includes(mode);
/** The rail and the screens it opens share one width, so moving between them never jumps. */
export const dockWidthKey = (mode: DockMode): DockMode => (inRail(mode) ? "overview" : mode);
export const NEW_PERSONA = "__new__";

export interface Toast {
  id: number;
  kind: ToastKind;
  text: string;
  title?: string;
  /** One button, such as Undo; the toast closes when it is used. */
  action?: { label: string; run: () => void };
}

export interface Transcript {
  items: ChatItem[];
  /** ws = live snapshot; rest = fetched over HTTP; stale = no longer live. */
  source: "ws" | "rest" | "stale";
  /** The server's revision of exactly these items; gone once one changes. */
  rev?: string;
  /** Events before the first of these that the server has and this client hasn't fetched. */
  earlier?: number;
}

export interface UiPrefs {
  dock: DockMode | null;
  widths: Record<DockMode, number>;
  /** The pane on the left, with the goals and conversations (⌘\\). */
  listOpen: boolean;
  /** Its sections that are folded. */
  folded: { goals: boolean; conversations: boolean };
  textSize: TextSize;
  /** Syntax colours in code blocks. */
  highlight: boolean;
  /** Where a file from the Changes pane opens. */
  editor: EditorChoice;
  /** The plan above the message box is open (⌃T). */
  planOpen: boolean;
}

export type TextSize = "small" | "default" | "large";
export type EditorChoice = "text" | "vscode" | "cursor" | "zed";

export interface MemoryPaneState {
  sub: "saved" | "current" | "history";
  query: string;
  type: string;
  status: string;
  expanded: string | null;
  period: "today" | "all";
}

export const DEFAULT_MEMORY_PANE: MemoryPaneState = {
  sub: "saved",
  query: "",
  type: "",
  status: "",
  expanded: null,
  period: "today",
};

export interface SettingsDraft {
  base: PersonaConfigView;
  draft: PersonaConfigView;
  /** Only for a new persona. */
  newId?: string;
  result?: SaveResult | null;
  error?: string | null;
  /** The persona changed outside this form (e.g. "Always allow") while it had unsaved edits. */
  outdated?: boolean;
}

/** Open persona Settings at a section, optionally adding a credential rule to the draft (never saved by itself). */
export interface SettingsFocus {
  personaId: string;
  section: "connections";
  rule?: { connection: string; rule: CredentialRule };
  seq: number;
}

export interface DraftAttachment {
  key: string;
  name: string;
  size: number;
  mediaType: string;
  status: "uploading" | "done" | "error";
  progress: number;
  meta?: AttachmentMeta;
  error?: string;
  /** Object URL for image thumbnails in this browser session. */
  previewUrl?: string;
}

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS = 20;

/** Attachment id -> local object URL, so sent images can show a thumbnail in this browser session. */
export const attachmentPreviews = new Map<string, string>();

export interface NetworkFilters {
  query: string;
  range: "hour" | "today" | "all";
  onlyBlocked: boolean;
  expanded: string | null;
}

export interface State {
  token: string | null;
  server: ServerState;
  ws: WsState;
  loaded: boolean;
  runtime: RuntimeStatus | null;
  /** What the connected server says it is; "older" when it doesn't say. */
  serverVersion: string | null;
  providers: ProviderStatus[];
  personas: PersonaSummary[];
  connections: ConnectionStatus[];
  /** Static credential ref -> when it last changed, for the "reloaded, no restart" line. */
  credentialFlash: Record<string, number>;
  migration: MigrationNote | null;
  ruleOrder: RuleOrderNote | null;
  secretsError: string | null; // why secrets.yaml / secrets.env cannot be read
  skills: SkillSummary[];
  /** null = not loaded or the server has no /api/models. */
  models: ModelOption[] | null;
  /** null = the server has no /api/approvals; pending calls are derived from loaded transcripts. */
  approvals: PendingApproval[] | null;
  /** personaId -> sessionId of the conversation on screen */
  conversations: Record<string, string>;
  conversationError: Record<string, string>;
  sessions: Record<string, SessionSummary>;
  transcripts: Record<string, Transcript>;
  egress: EgressEvent[];
  selectedPersonaId: string | null;
  /** Settings shows the new-persona draft instead of the selected persona. */
  settingsNew: boolean;
  /** The settings section opened from the list of cards; null shows the list. */
  settingsSection: string | null;
  settingsFocus: SettingsFocus | null;
  drafts: Record<string, SettingsDraft>;
  memoryPane: Record<string, MemoryPaneState>;
  composer: Record<string, string>;
  /** Passages quoted from the conversation, each with its own reply, sent with the next message. */
  quotes: Record<string, DraftQuote[]>;
  attachments: Record<string, DraftAttachment[]>;
  network: NetworkFilters;
  focusApproval: { sessionId: string; toolUseId: string; seq: number } | null;
  focusItem: { sessionId: string; itemId: string; seq: number } | null;
  personaMenuSeq: number;
  /** Files, folders and conversations @-mentioned in the draft, per persona. */
  mentions: Record<string, Mention[]>;
  paletteOpen: boolean;
  /** Bumped to open the rewind menu on a message. */
  rewindAsk: { sessionId: string; itemId: string; seq: number } | null;
  /** A persona file chosen for import; the import pane previews it. */
  importFile: { name: string; text: string } | null;
  usageRev: Record<string, number>;
  memoryRev: Record<string, number>;
  trackerRev: Record<string, number>;
  triggersRev: Record<string, number>;
  changesRev: Record<string, number>;
  toasts: Toast[];
  ui: UiPrefs;
  /** sessionId -> its updatedAt when it was last on screen: newer means unread. */
  seen: Record<string, string>;
  /** Bumped to start renaming the conversation on screen (F2, or a row's Rename). */
  renameSeq: { sessionId: string; seq: number } | null;
  /** Playbook runs by id (live ones, and finished ones once loaded); a run's page replaces the conversation. */
  runs: Record<string, RunSummary>;
  runPage: string | null;
  runStepRev: Record<string, number>;
  playbooksRev: Record<string, number>;
  /** The line to start a goal with is on screen instead of a conversation. A run's page shows over either. */
  newGoal: boolean;
  /** Playbooks for goals, also those waiting for your approval; null until loaded. */
  goalPlaybooks: PlaybookSummary[] | null;
  /** The playbook whose inputs form is open (palette, settings). */
  runDialog: { personaId: string; name: string } | null;
}

const PREFS_KEY = "swan.ui.v1";
const SELECTION_KEY = "swan.persona.v1";
const COMPOSER_KEY = "swan.composer.v1";
const QUOTES_KEY = "swan.quotes.v1";
const MENTIONS_KEY = "swan.mentions.v1";
const SEEN_KEY = "swan.seen.v1";
const MAX_EGRESS = 2000;

export const DOCK_DEFAULT = 380;
export const CHANGES_DEFAULT = 680; // code needs the room
const DEFAULT_UI: UiPrefs = {
  listOpen: true,
  folded: { goals: false, conversations: false },
  textSize: "default",
  highlight: true,
  editor: "text",
  planOpen: true,
  dock: null,
  widths: { overview: DOCK_DEFAULT, settings: DOCK_DEFAULT, swan: DOCK_DEFAULT, memory: DOCK_DEFAULT, usage: DOCK_DEFAULT, network: DOCK_DEFAULT, attachments: DOCK_DEFAULT, import: DOCK_DEFAULT, tracker: DOCK_DEFAULT, triggers: DOCK_DEFAULT, changes: CHANGES_DEFAULT, runs: DOCK_DEFAULT },
};

/** Saved prefs hold every width, chosen or not; 400 and 440 were earlier defaults, so they move to the new one. */
function loadUi(): UiPrefs {
  const ui = loadPref<Partial<UiPrefs>>(PREFS_KEY, {});
  const widths = { ...DEFAULT_UI.widths, ...ui.widths };
  for (const k of Object.keys(widths) as DockMode[]) if (widths[k] === 400 || widths[k] === 440) widths[k] = DOCK_DEFAULT;
  // A pane an earlier version had is closed.
  // Before 0.7.2 the goals had a screen of their own: the pane that took its place shows once, then it is as you leave it.
  return { ...DEFAULT_UI, ...ui, listOpen: ui.folded ? !!ui.listOpen : true, widths, dock: ui.dock && ui.dock in DEFAULT_UI.widths ? ui.dock : null };
}

function initState(): State {
  const token = readToken();
  return {
    token,
    server: token ? "loading" : "no-token",
    ws: { status: "connecting", attempt: 0, nextRetryAt: null },
    loaded: false,
    runtime: null,
    serverVersion: null,
    providers: [],
    personas: [],
    connections: [],
    credentialFlash: {},
    migration: null,
    ruleOrder: null,
    secretsError: null,
    skills: [],
    models: null,
    approvals: null,
    conversations: {},
    conversationError: {},
    sessions: {},
    transcripts: {},
    egress: [],
    selectedPersonaId: loadPref<{ id: string | null }>(SELECTION_KEY, { id: null }).id,
    settingsNew: false,
    settingsSection: null,
    settingsFocus: null,
    drafts: {},
    memoryPane: {},
    composer: loadPref<Record<string, string>>(COMPOSER_KEY, {}),
    quotes: loadPref<Record<string, DraftQuote[]>>(QUOTES_KEY, {}),
    attachments: {},
    network: { query: "", range: "today", onlyBlocked: false, expanded: null },
    focusApproval: null,
    focusItem: null,
    personaMenuSeq: 0,
    mentions: loadPref<Record<string, Mention[]>>(MENTIONS_KEY, {}),
    paletteOpen: false,
    rewindAsk: null,
    importFile: null,
    usageRev: {},
    memoryRev: {},
    trackerRev: {},
    triggersRev: {},
    changesRev: {},
    toasts: [],
    ui: loadUi(),
    seen: loadPref<Record<string, string>>(SEEN_KEY, {}),
    renameSeq: null,
    runs: {},
    runPage: null,
    runStepRev: {},
    playbooksRev: {},
    newGoal: false,
    goalPlaybooks: null,
    runDialog: null,
  };
}

// ---------- Reducer ----------

type Action =
  | { type: "server"; server: ServerState }
  | { type: "ws"; ws: WsState }
  | { type: "loaded" }
  | { type: "runtime"; runtime: RuntimeStatus }
  | { type: "server.version"; version: string }
  | { type: "providers"; providers: ProviderStatus[] }
  | { type: "personas"; personas: PersonaSummary[] }
  | { type: "persona.upsert"; persona: PersonaSummary }
  | { type: "connections"; connections: ConnectionStatus[]; changed?: string[] }
  | { type: "connection.upsert"; connection: ConnectionStatus; changed?: string }
  | { type: "connection.remove"; name: string }
  | { type: "migration"; note: MigrationNote | null }
  | { type: "ruleOrder"; note: RuleOrderNote | null }
  | { type: "list"; open: boolean }
  | { type: "uiPrefs"; patch: Partial<Pick<UiPrefs, "textSize" | "highlight" | "editor" | "planOpen" | "folded">> }
  | { type: "mentions"; personaId: string; mentions: Mention[] }
  | { type: "palette"; open: boolean }
  | { type: "rewind.ask"; sessionId: string; itemId: string }
  | { type: "seen"; sessionId: string; at: string }
  | { type: "rename.start"; sessionId: string }
  | { type: "secrets"; error: string | null }
  | { type: "skills"; skills: SkillSummary[] }
  | { type: "models"; models: ModelOption[] | null }
  | { type: "approvals"; approvals: PendingApproval[] | null }
  | { type: "sessions"; sessions: SessionSummary[] }
  | { type: "session.upsert"; session: SessionSummary }
  | { type: "session.remove"; id: string }
  | { type: "conversation"; personaId: string; session: SessionSummary; items: ChatItem[]; earlier?: number; rev?: string; keepPage?: boolean }
  | { type: "conversation.show"; personaId: string; sessionId: string }
  | { type: "conversation.error"; personaId: string; error: string | null }
  | { type: "transcript.set"; sessionId: string; items: ChatItem[]; earlier?: number; source: "ws" | "rest"; rev?: string }
  | { type: "transcript.earlier"; sessionId: string; items: ChatItem[]; earlier: number }
  | { type: "transcript.live"; sessionId: string }
  | { type: "transcripts.stale" }
  | { type: "item.put"; sessionId: string; item: ChatItem; added?: boolean }
  | { type: "item.deltas"; deltas: Array<{ sessionId: string; itemId: string; delta: string }> }
  | { type: "egress.merge"; events: EgressEvent[] }
  | { type: "egress.add"; event: EgressEvent }
  | { type: "select.persona"; id: string | null }
  | { type: "dock"; dock: DockMode | null }
  | { type: "dock.width"; mode: DockMode; width: number }
  | { type: "settings.new"; isNew: boolean }
  | { type: "import.file"; file: { name: string; text: string } | null }
  | { type: "settings.section"; section: string | null }
  | { type: "settings.focus"; focus: SettingsFocus | null }
  | { type: "draft.set"; key: string; draft: SettingsDraft | null }
  | { type: "memoryPane"; personaId: string; patch: Partial<MemoryPaneState> }
  | { type: "composer"; personaId: string; text: string }
  | { type: "quotes"; personaId: string; quotes: DraftQuote[] }
  | { type: "network"; patch: Partial<NetworkFilters> }
  | { type: "att.add"; personaId: string; att: DraftAttachment }
  | { type: "att.update"; personaId: string; key: string; patch: Partial<DraftAttachment> }
  | { type: "att.remove"; personaId: string; key: string }
  | { type: "att.clear"; personaId: string; keys: string[] }
  | { type: "focus.approval"; sessionId: string; toolUseId: string }
  | { type: "focus.item"; sessionId: string; itemId: string }
  | { type: "personaMenu.open" }
  | { type: "rev"; which: "usageRev" | "memoryRev" | "trackerRev" | "triggersRev" | "changesRev"; personaId: string }
  | { type: "runs"; runs: RunSummary[] }
  | { type: "run.upsert"; run: RunSummary }
  | { type: "run.page"; id: string | null }
  | { type: "run.step"; id: string }
  | { type: "playbooks.rev"; personaId: string }
  | { type: "goal.new"; open: boolean }
  | { type: "goals.playbooks"; playbooks: PlaybookSummary[] }
  | { type: "run.dialog"; dialog: { personaId: string; name: string } | null }
  | { type: "toast.add"; toast: Toast }
  | { type: "toast.remove"; id: number };

function lastIndexById(items: ChatItem[], id: string): number {
  for (let i = items.length - 1; i >= 0; i--) if (items[i].id === id) return i;
  return -1;
}

function putItem(items: ChatItem[], item: ChatItem): ChatItem[] {
  const idx = lastIndexById(items, item.id);
  if (idx === -1) return [...items, item];
  const next = items.slice();
  next[idx] = item;
  return next;
}

function appendDelta(items: ChatItem[], itemId: string, delta: string): ChatItem[] {
  const idx = lastIndexById(items, itemId);
  if (idx === -1) return items;
  const it = items[idx];
  if (!("text" in it)) return items;
  const next = items.slice();
  next[idx] = { ...it, text: it.text + delta } as ChatItem;
  return next;
}

function mergeEgress(existing: EgressEvent[], incoming: EgressEvent[]): EgressEvent[] {
  if (incoming.length === 0) return existing;
  const map = new Map<string, EgressEvent>();
  for (const e of existing) map.set(e.id, e);
  for (const e of incoming) map.set(e.id, e);
  const all = [...map.values()].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return all.length > MAX_EGRESS ? all.slice(all.length - MAX_EGRESS) : all;
}

function reducer(state: State, a: Action): State {
  switch (a.type) {
    case "server":
      return state.server === a.server ? state : { ...state, server: a.server };
    case "ws":
      return { ...state, ws: a.ws };
    case "loaded":
      return state.loaded ? state : { ...state, loaded: true };
    case "runtime":
      return { ...state, runtime: a.runtime };
    case "server.version":
      return { ...state, serverVersion: a.version };
    case "providers":
      return { ...state, providers: a.providers };
    case "personas": {
      let selectedPersonaId = state.selectedPersonaId;
      if (selectedPersonaId && !a.personas.some((p) => p.id === selectedPersonaId)) selectedPersonaId = null;
      if (!selectedPersonaId && a.personas.length > 0) selectedPersonaId = a.personas[0].id;
      return { ...state, personas: a.personas, selectedPersonaId };
    }
    case "persona.upsert": {
      const exists = state.personas.some((p) => p.id === a.persona.id);
      const personas = exists
        ? state.personas.map((p) => (p.id === a.persona.id ? a.persona : p))
        : [...state.personas, a.persona];
      return { ...state, personas };
    }
    case "connections": {
      let flash = state.credentialFlash;
      if (a.changed && a.changed.length > 0) {
        const now = Date.now();
        flash = { ...flash };
        for (const n of a.changed) flash[n] = now;
      }
      return { ...state, connections: a.connections, credentialFlash: flash };
    }
    case "connection.upsert": {
      const exists = state.connections.some((c) => c.name === a.connection.name);
      const connections = exists
        ? state.connections.map((c) => (c.name === a.connection.name ? a.connection : c))
        : [...state.connections, a.connection].sort((x, y) => x.name.localeCompare(y.name));
      const credentialFlash = a.changed ? { ...state.credentialFlash, [a.changed]: Date.now() } : state.credentialFlash;
      return { ...state, connections, credentialFlash };
    }
    case "connection.remove":
      return { ...state, connections: state.connections.filter((c) => c.name !== a.name) };
    case "migration":
      return { ...state, migration: a.note };
    case "ruleOrder":
      return { ...state, ruleOrder: a.note };
    case "list":
      return { ...state, ui: { ...state.ui, listOpen: a.open } };
    case "uiPrefs":
      return { ...state, ui: { ...state.ui, ...a.patch } };
    case "mentions":
      return { ...state, mentions: { ...state.mentions, [a.personaId]: a.mentions } };
    case "palette":
      return state.paletteOpen === a.open ? state : { ...state, paletteOpen: a.open };
    case "rewind.ask":
      return { ...state, rewindAsk: { sessionId: a.sessionId, itemId: a.itemId, seq: (state.rewindAsk?.seq ?? 0) + 1 } };
    case "seen":
      return state.seen[a.sessionId] === a.at ? state : { ...state, seen: { ...state.seen, [a.sessionId]: a.at } };
    case "rename.start":
      return { ...state, renameSeq: { sessionId: a.sessionId, seq: (state.renameSeq?.seq ?? 0) + 1 } };
    case "secrets":
      return { ...state, secretsError: a.error };
    case "skills":
      return { ...state, skills: a.skills };
    case "models":
      return { ...state, models: a.models };
    case "approvals":
      return { ...state, approvals: a.approvals };
    case "sessions": {
      const sessions = { ...state.sessions };
      for (const s of a.sessions) sessions[s.id] = s;
      // A conversation Swan has not shown before starts as read; only later activity marks it.
      let seen = state.seen;
      for (const s of a.sessions)
        if (!seen[s.id]) {
          if (seen === state.seen) seen = { ...seen };
          seen[s.id] = s.updatedAt;
        }
      return { ...state, sessions, seen };
    }
    case "session.upsert": {
      const onScreen = state.conversations[a.session.personaId] === a.session.id && state.selectedPersonaId === a.session.personaId && !state.runPage && !state.newGoal;
      const seen = (onScreen || !state.seen[a.session.id]) && state.seen[a.session.id] !== a.session.updatedAt ? { ...state.seen, [a.session.id]: a.session.updatedAt } : state.seen;
      return { ...state, sessions: { ...state.sessions, [a.session.id]: a.session }, seen };
    }
    case "session.remove": {
      if (!state.sessions[a.id]) return state;
      const sessions = { ...state.sessions };
      delete sessions[a.id];
      const transcripts = { ...state.transcripts };
      delete transcripts[a.id];
      const conversations = { ...state.conversations };
      for (const [pid, sid] of Object.entries(conversations)) if (sid === a.id) delete conversations[pid];
      const seen = { ...state.seen };
      delete seen[a.id];
      return { ...state, sessions, transcripts, conversations, seen };
    }
    case "conversation": {
      const cur = state.transcripts[a.session.id];
      const transcripts =
        cur?.source === "ws"
          ? state.transcripts
          : { ...state.transcripts, [a.session.id]: { items: reuseItems(cur?.items, a.items), source: "rest" as const, rev: a.rev, earlier: a.earlier } };
      const conversationError = { ...state.conversationError };
      delete conversationError[a.personaId];
      return {
        ...state,
        conversations: { ...state.conversations, [a.personaId]: a.session.id },
        sessions: { ...state.sessions, [a.session.id]: a.session },
        seen: { ...state.seen, [a.session.id]: a.session.updatedAt },
        transcripts,
        conversationError,
        // Opening a conversation leaves the goals and a run's page; loading one behind them doesn't.
        ...(a.keepPage ? {} : { runPage: null, newGoal: false }),
      };
    }
    case "conversation.show": {
      // One already loaded: on screen at once, and brought up to date by subscribing to it.
      const conversationError = { ...state.conversationError };
      delete conversationError[a.personaId];
      return {
        ...state,
        conversations: { ...state.conversations, [a.personaId]: a.sessionId },
        seen: { ...state.seen, [a.sessionId]: state.sessions[a.sessionId]!.updatedAt },
        conversationError,
        runPage: null,
        newGoal: false,
      };
    }
    case "conversation.error": {
      const conversationError = { ...state.conversationError };
      if (a.error) conversationError[a.personaId] = a.error;
      else delete conversationError[a.personaId];
      return { ...state, conversationError };
    }
    case "transcript.set": {
      const cur = state.transcripts[a.sessionId];
      if (a.source === "rest" && cur?.source === "ws") return state;
      return { ...state, transcripts: { ...state.transcripts, [a.sessionId]: { items: reuseItems(cur?.items, a.items), source: a.source, rev: a.rev, earlier: a.earlier } } };
    }
    case "transcript.earlier": {
      const cur = state.transcripts[a.sessionId];
      if (!cur) return state;
      const have = new Set(cur.items.map((it) => it.id));
      return { ...state, transcripts: { ...state.transcripts, [a.sessionId]: { ...cur, items: [...a.items.filter((it) => !have.has(it.id)), ...cur.items], earlier: a.earlier } } };
    }
    case "transcript.live": {
      const cur = state.transcripts[a.sessionId];
      if (!cur || cur.source === "ws") return state;
      return { ...state, transcripts: { ...state.transcripts, [a.sessionId]: { ...cur, source: "ws" } } };
    }
    case "transcripts.stale": {
      const transcripts: Record<string, Transcript> = {};
      for (const [k, t] of Object.entries(state.transcripts)) transcripts[k] = t.source === "ws" ? { ...t, source: "stale" } : t;
      return { ...state, transcripts };
    }
    case "item.put": {
      const cur = state.transcripts[a.sessionId];
      if (!cur) return state;
      // An event that changed before the page this client has: it isn't shown, so there's nothing to update.
      if (!a.added && cur.earlier && lastIndexById(cur.items, a.item.id) === -1) return state;
      return { ...state, transcripts: { ...state.transcripts, [a.sessionId]: { items: putItem(cur.items, a.item), source: cur.source, earlier: cur.earlier } } };
    }
    case "item.deltas": {
      let transcripts = state.transcripts;
      for (const d of a.deltas) {
        const cur = transcripts[d.sessionId];
        if (!cur) continue;
        const items = appendDelta(cur.items, d.itemId, d.delta);
        if (items === cur.items) continue;
        if (transcripts === state.transcripts) transcripts = { ...transcripts };
        transcripts[d.sessionId] = { items, source: cur.source, earlier: cur.earlier };
      }
      return transcripts === state.transcripts ? state : { ...state, transcripts };
    }
    case "egress.merge":
      return { ...state, egress: mergeEgress(state.egress, a.events) };
    case "egress.add": {
      const list = state.egress;
      const last = list[list.length - 1];
      if (!last || (last.ts <= a.event.ts && !list.some((e) => e.id === a.event.id))) {
        const egress = list.length >= MAX_EGRESS ? [...list.slice(list.length - MAX_EGRESS + 1), a.event] : [...list, a.event];
        return { ...state, egress };
      }
      return { ...state, egress: mergeEgress(list, [a.event]) };
    }
    case "select.persona":
      if (a.id === state.selectedPersonaId) return { ...state, settingsNew: false };
      return { ...state, selectedPersonaId: a.id, settingsNew: false, newGoal: false, runPage: state.runPage && state.runs[state.runPage]?.personaId === a.id ? state.runPage : null };
    case "dock":
      return { ...state, ui: { ...state.ui, dock: a.dock } };
    case "runs":
      return { ...state, runs: { ...state.runs, ...Object.fromEntries(a.runs.map((r) => [r.id, newerRun(state.runs[r.id], r)])) } };
    case "run.upsert":
      return { ...state, runs: { ...state.runs, [a.run.id]: newerRun(state.runs[a.run.id], a.run) } };
    case "goal.new":
      return { ...state, newGoal: a.open, runPage: null };
    case "goals.playbooks":
      return { ...state, goalPlaybooks: a.playbooks };
    case "run.page":
      return { ...state, runPage: a.id, ...(a.id ? { newGoal: false } : {}) };
    case "run.step":
      return { ...state, runStepRev: { ...state.runStepRev, [a.id]: (state.runStepRev[a.id] ?? 0) + 1 } };
    case "playbooks.rev":
      return { ...state, playbooksRev: { ...state.playbooksRev, [a.personaId]: (state.playbooksRev[a.personaId] ?? 0) + 1 } };
    case "run.dialog":
      return { ...state, runDialog: a.dialog };
    case "dock.width":
      return { ...state, ui: { ...state.ui, widths: { ...state.ui.widths, [a.mode]: a.width } } };
    case "settings.new":
      return { ...state, settingsNew: a.isNew };
    case "import.file":
      return { ...state, importFile: a.file };
    case "settings.section":
      return { ...state, settingsSection: a.section };
    case "settings.focus":
      return { ...state, settingsFocus: a.focus };
    case "draft.set": {
      const drafts = { ...state.drafts };
      if (a.draft) drafts[a.key] = a.draft;
      else delete drafts[a.key];
      return { ...state, drafts };
    }
    case "memoryPane": {
      const cur = state.memoryPane[a.personaId] ?? DEFAULT_MEMORY_PANE;
      return { ...state, memoryPane: { ...state.memoryPane, [a.personaId]: { ...cur, ...a.patch } } };
    }
    case "composer":
      return { ...state, composer: { ...state.composer, [a.personaId]: a.text } };
    case "quotes":
      return { ...state, quotes: { ...state.quotes, [a.personaId]: a.quotes } };
    case "network":
      return { ...state, network: { ...state.network, ...a.patch } };
    case "att.add":
      return { ...state, attachments: { ...state.attachments, [a.personaId]: [...(state.attachments[a.personaId] ?? []), a.att] } };
    case "att.update": {
      const list = state.attachments[a.personaId];
      if (!list) return state;
      return {
        ...state,
        attachments: { ...state.attachments, [a.personaId]: list.map((x) => (x.key === a.key ? { ...x, ...a.patch } : x)) },
      };
    }
    case "att.remove":
      return {
        ...state,
        attachments: { ...state.attachments, [a.personaId]: (state.attachments[a.personaId] ?? []).filter((x) => x.key !== a.key) },
      };
    case "att.clear":
      return {
        ...state,
        attachments: {
          ...state.attachments,
          [a.personaId]: (state.attachments[a.personaId] ?? []).filter((x) => !a.keys.includes(x.key)),
        },
      };
    case "focus.approval":
      return {
        ...state,
        focusApproval: { sessionId: a.sessionId, toolUseId: a.toolUseId, seq: (state.focusApproval?.seq ?? 0) + 1 },
      };
    case "focus.item":
      return { ...state, focusItem: { sessionId: a.sessionId, itemId: a.itemId, seq: (state.focusItem?.seq ?? 0) + 1 } };
    case "personaMenu.open":
      return { ...state, personaMenuSeq: state.personaMenuSeq + 1 };
    case "rev":
      return { ...state, [a.which]: { ...state[a.which], [a.personaId]: (state[a.which][a.personaId] ?? 0) + 1 } };
    case "toast.add": {
      const dupe = state.toasts.find((t) => t.text === a.toast.text && t.kind === a.toast.kind);
      const toasts = dupe ? state.toasts.filter((t) => t !== dupe) : state.toasts;
      return { ...state, toasts: [...toasts.slice(-4), a.toast] };
    }
    case "toast.remove":
      return { ...state, toasts: state.toasts.filter((t) => t.id !== a.id) };
  }
}

let attachSeq = 0;
/** Never reused, so each "Add rule…" reopens the section even after the previous focus was cleared. */
let focusSeq = 0;
const uploads = new Map<string, () => void>();

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const url = String(r.result ?? "");
      resolve(url.slice(url.indexOf(",") + 1));
    };
    r.onerror = () => reject(new Error("Could not read the file"));
    r.readAsDataURL(file);
  });
}

// ---------- Actions ----------

export interface Actions {
  getState(): State;
  toast(kind: ToastKind, text: string, title?: string, action?: Toast["action"]): void;
  dismissToast(id: number): void;
  reportError(e: unknown, context?: string): void;
  retryConnection(): void;

  selectPersona(id: string): void;
  toggleDock(mode: DockMode): void;
  openDock(mode: DockMode | null): void;
  setDockWidth(mode: DockMode, width: number): void;
  /** The selected persona's settings, or the new-persona draft; `section` opens one section instead of the list. */
  /** `personaId`: that persona's, without leaving what is on screen. */
  openSettings(opts?: { isNew?: boolean; section?: string; personaId?: string }): void;
  setSettingsSection(section: string | null): void;
  /** Swan's own settings: providers, connections and the sandbox. */
  openSwanSettings(): void;
  /** Read a persona file and open the import pane on it. */
  startImport(file: File): Promise<void>;
  closeImport(): void;
  /** Open this persona's Connections settings with `rule` added to the draft. */
  addRuleInSettings(personaId: string, connection: string, rule: CredentialRule): void;
  clearSettingsFocus(): void;
  setDraft(key: string, draft: SettingsDraft | null): void;
  setMemoryPane(personaId: string, patch: Partial<MemoryPaneState>): void;
  openUsage(): void;
  setComposer(personaId: string, text: string): void;
  setQuotes(personaId: string, quotes: DraftQuote[]): void;
  /** Fetches the page of events before the earliest one this client has. */
  loadEarlier(sessionId: string): Promise<void>;
  setNetwork(patch: Partial<NetworkFilters>): void;
  openPersonaMenu(): void;
  jumpToApproval(a?: PendingApproval): void;
  jumpToItem(personaId: string, itemId: string, sessionId?: string): void;

  loadConversation(personaId: string): Promise<void>;
  openConversation(personaId: string, sessionId: string): Promise<void>;
  /** A run's page in place of the conversation (null goes back). */
  openRun(id: string | null): void;
  /** The line to start a goal of the selected persona with. */
  openNewGoal(open: boolean): void;
  /** Start a goal from what was typed; the list shows it. */
  startGoal(p: PlaybookSummary, text: string): Promise<boolean>;
  /** Answer what a run waits for; false when it wasn't taken. */
  replyToRun(id: string, need: string, reply: { option?: string; comment?: string }): Promise<boolean>;
  commentOnRun(id: string, text: string): Promise<boolean>;
  setRunStages(id: string, stages: string[]): Promise<boolean>;
  /** The inputs form for running a playbook (null closes it). */
  openRunDialog(dialog: { personaId: string; name: string } | null): void;
  /** Start a run; its page opens. False when it was refused (the toast says why). */
  startRun(personaId: string, name: string, inputs: Record<string, unknown>): Promise<boolean>;
  /** Opens an empty conversation of the persona, starting one only if it has none. */
  newConversation(personaId: string): Promise<void>;
  renameConversation(sessionId: string, title: string): Promise<boolean>;
  /** A copy of the conversation to take in another direction; it opens once made. */
  forkConversation(personaId: string, sessionId: string): Promise<boolean>;
  /** Into the trash, with Undo in a toast; if it was on screen, the next most recent opens. */
  deleteConversation(personaId: string, sessionId: string): Promise<boolean>;
  archiveConversation(personaId: string, sessionId: string, archived: boolean): Promise<boolean>;
  toggleList(open?: boolean): void;
  setUiPrefs(patch: Partial<Pick<UiPrefs, "textSize" | "highlight" | "editor" | "planOpen" | "folded">>): void;
  setMentions(personaId: string, mentions: Mention[]): void;
  /** The command palette (⌘K). */
  openPalette(open: boolean): void;
  /** Open the rewind menu on a message (Esc Esc, or the palette). */
  askRewind(sessionId: string, itemId: string): void;
  /** Back to before a message; its text (and mentions) go back in the box. False when it failed. */
  rewind(sessionId: string, itemId: string, mode: RewindMode, opts?: { quiet?: boolean; toBox?: boolean; overwriteEdits?: boolean }): Promise<RewindResult | null>;
  /** A new conversation with the transcript up to (not including) that message, whose text goes in its box. */
  forkFrom(personaId: string, sessionId: string, itemId: string): Promise<boolean>;
  /** Start renaming the conversation on screen in place. */
  startRename(sessionId: string): void;
  editQueued(sessionId: string, queuedId: string, text: string): Promise<boolean>;
  removeQueued(sessionId: string, queuedId: string): Promise<boolean>;
  dismissRuleOrder(): Promise<void>;
  refreshEgress(): Promise<void>;
  refreshProviders(): Promise<void>;
  refreshModels(): Promise<void>;

  /** mode "next" waits for the running turn to end (Tab); "steer" is read before the next step (Enter). */
  sendMessage(sessionId: string, text: string, attachmentIds?: string[], mode?: "steer" | "next", mentions?: Mention[], pastes?: PasteSpan[]): Promise<boolean>;
  addAttachments(personaId: string, files: File[]): void;
  removeAttachment(personaId: string, key: string): void;
  clearAttachments(personaId: string, keys: string[]): void;
  interrupt(sessionId: string): Promise<void>;
  /** agentId "all" stops every sub-agent of the session; false when the request failed. */
  stopAgent(sessionId: string, agentId: string): Promise<boolean>;
  approve(sessionId: string, toolUseId: string, body: ApprovalBody): Promise<boolean>;
  removeAllowance(sessionId: string, rule: string): Promise<void>;
  resetAllowances(sessionId: string): Promise<void>;
  /** The model of one conversation, from its next turn. */
  setModel(sessionId: string, model: ModelChoice): Promise<void>;

  /** These throw so forms can show the error inline. */
  saveConfig(personaId: string, view: PersonaConfigView): Promise<SaveResult>;
  createPersona(id: string, yaml: string): Promise<PersonaSummary>;
  putCredential(conn: string, name: string, body: CredentialUpsert): Promise<ConnectionStatus>;
  deleteCredential(conn: string, name: string): Promise<void>;
  setProviderKey(provider: string, value: string): Promise<void>;
  removeProviderKey(provider: string): Promise<void>;
  /** Reports errors itself; false when the action failed. */
  connectionAction(conn: string, action: ConnectionAction): Promise<boolean>;
  dismissMigration(): Promise<void>;
  rebuildRuntime(): Promise<void>;
  /** Deletes the persona with its conversation and memory, and closes its settings. Throws on failure. */
  deletePersona(id: string): Promise<void>;
  /** "retry" checks Podman again; "setup" creates its machine. */
  prepareRuntime(kind: "retry" | "setup"): Promise<void>;
}

interface Store {
  /** Read what you need during render: the component redraws when one of those keys changes. */
  state: State;
  actions: Actions;
}

const StoreContext = createContext<{ store: ReducerStore<State, Action>; actions: Actions } | null>(null);

export function useStore(): Store {
  const s = useContext(StoreContext);
  if (!s) throw new Error("useStore outside StoreProvider");
  return { state: useTrackedState(s.store), actions: s.actions };
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const [store] = useState(() => createReducerStore(reducer, initState()));
  const { dispatch } = store;
  // This component alone redraws on every change, to run the effects below; its children are the same element.
  const state = useSyncExternalStore(store.subscribe, store.get);
  const stateRef = useMemo(() => ({ get current() { return store.get(); } }), [store]); // prettier-ignore
  const socketRef = useRef<EventSocket | null>(null);
  const toastSeq = useRef(0);
  const loadFailed = useRef(false);

  const { actions, loadAll, refreshGoals } = useMemo<{ actions: Actions; loadAll: () => Promise<void>; refreshGoals: () => Promise<void> }>(() => {
    const toast: Actions["toast"] = (kind, text, title, action) => {
      toastSeq.current += 1;
      dispatch({ type: "toast.add", toast: { id: toastSeq.current, kind, text, title, ...(action ? { action } : {}) } });
    };

    const reportError: Actions["reportError"] = (e, context) => {
      if (e instanceof ApiError && e.unreachable) {
        toast("error", "Cannot reach the Swan server");
        return;
      }
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) return;
      const msg = errorMessage(e);
      toast("error", context ? `${context}: ${msg}` : msg);
    };

    const refreshProviders = async () => {
      try {
        dispatch({ type: "providers", providers: await api.providers() });
      } catch {
        /* non-critical */
      }
    };

    const refreshModels = async () => {
      try {
        dispatch({ type: "models", models: await api.models() });
      } catch {
        dispatch({ type: "models", models: null });
      }
    };

    const refreshApprovals = async () => {
      try {
        dispatch({ type: "approvals", approvals: await api.approvals() });
      } catch (e) {
        if (isMissingEndpoint(e)) dispatch({ type: "approvals", approvals: null });
      }
    };

    const refreshEgress = async () => {
      try {
        dispatch({ type: "egress.merge", events: await api.egress({ limit: 1000 }) });
      } catch (e) {
        if (!(e instanceof ApiError && e.unreachable)) reportError(e, "Loading network activity");
      }
    };

    const openConversation = async (personaId: string, sessionId: string): Promise<void> => {
      const s = stateRef.current;
      if (s.transcripts[sessionId] && s.sessions[sessionId] && s.ws.status === "open") {
        dispatch({ type: "conversation.show", personaId, sessionId });
        return;
      }
      try {
        const res = await api.session(sessionId);
        dispatch({ type: "conversation", personaId, session: res.session, items: res.items, earlier: res.earlier, rev: res.rev });
      } catch (e) {
        if (!(e instanceof ApiError && e.unreachable)) dispatch({ type: "conversation.error", personaId, error: errorMessage(e) });
      }
    };

    const inflight = new Map<string, Promise<void>>();
    /** The conversation to open for a persona: ask the server; older servers fall back to the newest session. */
    const loadConversation = (personaId: string): Promise<void> => {
      const existing = inflight.get(personaId);
      if (existing) return existing;
      const p = (async () => {
        try {
          let res: { session: SessionSummary; items: ChatItem[]; earlier?: number; rev?: string };
          try {
            res = await api.conversation(personaId);
          } catch (e) {
            if (!isMissingEndpoint(e)) throw e;
            const list = await api.sessions(personaId);
            const session = list[0] ?? (await api.createSession(personaId));
            res = await api.session(session.id);
          }
          dispatch({ type: "conversation", personaId, session: res.session, items: res.items, earlier: res.earlier, rev: res.rev, keepPage: true });
        } catch (e) {
          if (e instanceof ApiError && e.unreachable) return;
          dispatch({ type: "conversation.error", personaId, error: errorMessage(e) });
        } finally {
          inflight.delete(personaId);
        }
      })();
      inflight.set(personaId, p);
      return p;
    };

    /** Servers before goals have none. */
    const refreshGoals = () =>
      api.playbooks().then(
        (list) => dispatch({ type: "goals.playbooks", playbooks: list.filter((p) => p.goal) }),
        () => {},
      );

    const loadAll = async () => {
      void api
        .ruleOrderNote()
        .then((note) => dispatch({ type: "ruleOrder", note }))
        .catch(() => {});
      const [runtime, providers, personas, connections, egress, sessions, skills, migration, secrets] = await Promise.allSettled([
        api.runtime(),
        api.providers(),
        api.personas(),
        api.connections(),
        api.egress({ limit: 1000 }),
        api.sessions(),
        api.skills(),
        api.migrationNote(),
        api.secretsStatus(),
      ]);
      if (runtime.status === "fulfilled") dispatch({ type: "runtime", runtime: runtime.value });
      if (providers.status === "fulfilled") dispatch({ type: "providers", providers: providers.value });
      if (connections.status === "fulfilled") dispatch({ type: "connections", connections: connections.value });
      if (migration.status === "fulfilled") dispatch({ type: "migration", note: migration.value ?? null });
      if (secrets.status === "fulfilled") dispatch({ type: "secrets", error: secrets.value.error });
      if (egress.status === "fulfilled") dispatch({ type: "egress.merge", events: egress.value });
      if (sessions.status === "fulfilled") dispatch({ type: "sessions", sessions: sessions.value });
      if (skills.status === "fulfilled") dispatch({ type: "skills", skills: skills.value });
      void refreshModels();
      void refreshApprovals();
      // Servers before playbooks have no runs: nothing to show.
      void api.runs(true).then((runs) => dispatch({ type: "runs", runs }), () => {});
      void refreshGoals();
      if (personas.status === "fulfilled") {
        dispatch({ type: "personas", personas: personas.value });
        dispatch({ type: "loaded" });
        loadFailed.current = false;
        const pid = stateRef.current.selectedPersonaId;
        if (pid) void loadConversation(pid);
      } else {
        loadFailed.current = true;
        const r = personas.reason;
        if (r instanceof ApiError && !r.unreachable && r.status !== 401 && r.status !== 403) {
          dispatch({ type: "loaded" });
          reportError(r, "Loading personas");
        }
      }
    };

    const conversationOf = (personaId: string) => stateRef.current.conversations[personaId];

    /** After a delete or archive: the persona's next most recent conversation, or a new one. */
    const openNext = async (personaId: string, goneId: string) => {
      const next = Object.values(stateRef.current.sessions)
        .filter((x) => x.personaId === personaId && x.id !== goneId && !x.archived && !x.trigger)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      if (next) await openConversation(personaId, next.id);
      else await loadConversation(personaId);
    };

    const actions: Actions = {
      getState: () => stateRef.current,
      toast,
      dismissToast: (id) => dispatch({ type: "toast.remove", id }),
      reportError,
      retryConnection: () => {
        socketRef.current?.retryNow();
        void loadAll();
      },

      selectPersona: (id) => {
        dispatch({ type: "select.persona", id });
        dispatch({ type: "goal.new", open: false });
        if (!conversationOf(id)) void loadConversation(id);
      },
      toggleDock: (mode) => {
        const s = stateRef.current;
        dispatch({ type: "dock", dock: s.ui.dock === mode ? null : mode });
      },
      openDock: (dock) => dispatch({ type: "dock", dock }),
      setDockWidth: (mode, width) => dispatch({ type: "dock.width", mode, width }),
      openSettings: (opts) => {
        if (opts?.personaId && opts.personaId !== stateRef.current.selectedPersonaId) dispatch({ type: "select.persona", id: opts.personaId });
        dispatch({ type: "settings.new", isNew: opts?.isNew ?? false });
        dispatch({ type: "settings.section", section: opts?.section ?? null });
        dispatch({ type: "dock", dock: "settings" });
      },
      setSettingsSection: (section) => dispatch({ type: "settings.section", section }),
      openSwanSettings: () => dispatch({ type: "dock", dock: "swan" }),
      startImport: async (file) => {
        if (file.size > 20 * 1024 * 1024) return toast("error", `${file.name} is larger than 20 MB; a persona file is much smaller.`, "Import");
        dispatch({ type: "import.file", file: { name: file.name, text: await file.text() } });
        dispatch({ type: "dock", dock: "import" });
      },
      closeImport: () => {
        dispatch({ type: "import.file", file: null });
        dispatch({ type: "dock", dock: null });
      },
      addRuleInSettings: (personaId, connection, rule) => {
        const s = stateRef.current;
        if (personaId !== s.selectedPersonaId) {
          dispatch({ type: "select.persona", id: personaId });
          if (!conversationOf(personaId)) void loadConversation(personaId);
        }
        focusSeq += 1;
        dispatch({ type: "settings.focus", focus: { personaId, section: "connections", rule: { connection, rule }, seq: focusSeq } });
        dispatch({ type: "settings.new", isNew: false });
        dispatch({ type: "settings.section", section: "connections" });
        dispatch({ type: "dock", dock: "settings" });
      },
      clearSettingsFocus: () => dispatch({ type: "settings.focus", focus: null }),
      setDraft: (key, draft) => dispatch({ type: "draft.set", key, draft }),
      setMemoryPane: (personaId, patch) => dispatch({ type: "memoryPane", personaId, patch }),
      openUsage: () => dispatch({ type: "dock", dock: "usage" }),
      setComposer: (personaId, text) => dispatch({ type: "composer", personaId, text }),
      setQuotes: (personaId, quotes) => dispatch({ type: "quotes", personaId, quotes }),
      loadEarlier: async (sessionId) => {
        const cur = stateRef.current.transcripts[sessionId];
        const first = cur?.items[0];
        if (!cur?.earlier || !first) return;
        try {
          const page = await api.earlierItems(sessionId, first.id);
          dispatch({ type: "transcript.earlier", sessionId, items: page.items, earlier: page.earlier });
        } catch (e) {
          reportError(e, "Couldn't load earlier events");
        }
      },
      setNetwork: (patch) => dispatch({ type: "network", patch }),
      addAttachments: (personaId, files) => {
        const sessionId = stateRef.current.conversations[personaId];
        const existing = (stateRef.current.attachments[personaId] ?? []).length;
        files.forEach((file, i) => {
          attachSeq += 1;
          const key = `a${attachSeq}`;
          const mediaType = file.type || "application/octet-stream";
          const previewUrl = mediaType.startsWith("image/") ? URL.createObjectURL(file) : undefined;
          const base: DraftAttachment = { key, name: file.name || "pasted file", size: file.size, mediaType, status: "uploading", progress: 0, previewUrl };
          const fail = (error: string) => dispatch({ type: "att.add", personaId, att: { ...base, status: "error", error } });
          if (existing + i >= MAX_ATTACHMENTS) return fail(`Only ${MAX_ATTACHMENTS} attachments per message`);
          if (file.size > MAX_ATTACHMENT_BYTES) return fail("Larger than 20 MB");
          if (!sessionId) return fail("The conversation is still opening");
          dispatch({ type: "att.add", personaId, att: base });
          const update = (patch: Partial<DraftAttachment>) => dispatch({ type: "att.update", personaId, key, patch });
          void (async () => {
            try {
              const data = await readBase64(file);
              const up = uploadAttachment(sessionId, { name: base.name, mediaType, data }, (f) => update({ progress: f }));
              uploads.set(key, up.abort);
              const meta = await up.promise;
              if (previewUrl) attachmentPreviews.set(meta.id, previewUrl);
              update({ status: "done", progress: 1, meta });
            } catch (e) {
              update({ status: "error", error: errorMessage(e) });
            } finally {
              uploads.delete(key);
            }
          })();
        });
      },
      removeAttachment: (personaId, key) => {
        const att = (stateRef.current.attachments[personaId] ?? []).find((x) => x.key === key);
        uploads.get(key)?.();
        if (att?.previewUrl && !(att.meta && attachmentPreviews.has(att.meta.id))) URL.revokeObjectURL(att.previewUrl);
        if (att?.meta) {
          const url = attachmentPreviews.get(att.meta.id);
          if (url) URL.revokeObjectURL(url);
          attachmentPreviews.delete(att.meta.id);
        }
        dispatch({ type: "att.remove", personaId, key });
      },
      clearAttachments: (personaId, keys) => dispatch({ type: "att.clear", personaId, keys }),
      openPersonaMenu: () => dispatch({ type: "personaMenu.open" }),
      jumpToApproval: (target) => {
        const s = stateRef.current;
        const a = target ?? pendingApprovals(s)[0];
        if (!a) return;
        if (a.personaId && a.personaId !== s.selectedPersonaId) {
          dispatch({ type: "select.persona", id: a.personaId });
        }
        // A run's step: its page shows the card.
        const run = Object.values(s.runs).find((r) => r.sessionId === a.sessionId);
        if (run) {
          dispatch({ type: "run.page", id: run.id });
          return;
        }
        dispatch({ type: "goal.new", open: false });
        // It may be waiting in another conversation; focus once that one is on screen.
        const focus = () => dispatch({ type: "focus.approval", sessionId: a.sessionId, toolUseId: a.toolUseId });
        if (a.personaId && s.conversations[a.personaId] !== a.sessionId) void openConversation(a.personaId, a.sessionId).then(focus);
        else focus();
      },
      jumpToItem: (personaId, itemId, sessionId) => {
        const s = stateRef.current;
        if (personaId !== s.selectedPersonaId) dispatch({ type: "select.persona", id: personaId });
        const sid = sessionId ?? s.conversations[personaId];
        if (!sid) return;
        dispatch({ type: "goal.new", open: false });
        const focus = () => dispatch({ type: "focus.item", sessionId: sid, itemId });
        if (s.conversations[personaId] !== sid) void openConversation(personaId, sid).then(focus);
        else focus();
      },

      loadConversation,
      openConversation,
      openRun: (id) => {
        if (id) {
          const r = stateRef.current.runs[id];
          if (r && r.personaId !== stateRef.current.selectedPersonaId) dispatch({ type: "select.persona", id: r.personaId });
        }
        dispatch({ type: "run.page", id });
      },
      openNewGoal: (open) => dispatch({ type: "goal.new", open }),
      startGoal: async (p, text) => {
        try {
          const run = await api.runPlaybook(p.personaId, p.name, { [p.goal!.from]: text });
          dispatch({ type: "run.upsert", run });
          dispatch({ type: "run.page", id: run.id });
          return true;
        } catch (e) {
          reportError(e, "Could not start the goal");
          return false;
        }
      },
      replyToRun: async (id, need, reply) => {
        try {
          dispatch({ type: "run.upsert", run: await api.replyToRun(id, need, reply) });
          return true;
        } catch (e) {
          reportError(e, "Could not send the answer");
          return false;
        }
      },
      commentOnRun: async (id, text) => {
        try {
          dispatch({ type: "run.upsert", run: await api.commentOnRun(id, text) });
          return true;
        } catch (e) {
          reportError(e, "Could not send the comment");
          return false;
        }
      },
      setRunStages: async (id, stages) => {
        try {
          dispatch({ type: "run.upsert", run: await api.setRunStages(id, stages) });
          return true;
        } catch (e) {
          reportError(e, "Could not change the stages");
          return false;
        }
      },
      openRunDialog: (dialog) => dispatch({ type: "run.dialog", dialog }),
      startRun: async (personaId, name, inputs) => {
        try {
          // Started by hand: it reports on its page and by notification, not into the open conversation.
          const r = await api.runPlaybook(personaId, name, inputs);
          dispatch({ type: "run.upsert", run: r });
          dispatch({ type: "run.page", id: r.id });
          return true;
        } catch (e) {
          reportError(e, `Could not start ${name}`);
          return false;
        }
      },
      newConversation: async (personaId) => {
        const s = stateRef.current;
        const empty = Object.values(s.sessions).find((x) => isEmptyConversation(x, s.transcripts[x.id]?.items) && x.personaId === personaId);
        try {
          await openConversation(personaId, empty?.id ?? (await api.createSession(personaId)).id);
        } catch (e) {
          toast("error", errorMessage(e), "Conversation");
        }
      },
      forkConversation: async (personaId, sessionId) => {
        const from = stateRef.current.sessions[sessionId]?.title;
        try {
          const fork = await api.forkSession(sessionId);
          dispatch({ type: "session.upsert", session: fork });
          await openConversation(personaId, fork.id);
          if (from) toast("success", `Forked from “${from}”`);
          return true;
        } catch (e) {
          toast("error", errorMessage(e), "Conversation");
          return false;
        }
      },
      renameConversation: async (sessionId, title) => {
        try {
          const session = await api.renameSession(sessionId, title);
          dispatch({ type: "session.upsert", session });
          dispatch({ type: "seen", sessionId, at: session.updatedAt });
          return true;
        } catch (e) {
          toast("error", errorMessage(e), "Conversation");
          return false;
        }
      },
      deleteConversation: async (personaId, sessionId) => {
        const s = stateRef.current;
        const title = s.sessions[sessionId]?.title ?? "the conversation";
        const onScreen = s.conversations[personaId] === sessionId;
        try {
          await api.deleteSession(sessionId);
          dispatch({ type: "session.remove", id: sessionId });
          if (onScreen) await openNext(personaId, sessionId);
          toast("info", `Deleted “${title}”`, undefined, {
            label: "Undo",
            run: () =>
              void api
                .restoreSession(sessionId)
                .then((back) => {
                  dispatch({ type: "session.upsert", session: back });
                  return openConversation(personaId, back.id);
                })
                .catch((e) => reportError(e, "Could not undo")),
          });
          return true;
        } catch (e) {
          toast("error", errorMessage(e), "Conversation");
          return false;
        }
      },
      archiveConversation: async (personaId, sessionId, archived) => {
        const s = stateRef.current;
        const title = s.sessions[sessionId]?.title ?? "the conversation";
        try {
          const session = await api.archiveSession(sessionId, archived);
          dispatch({ type: "session.upsert", session });
          dispatch({ type: "seen", sessionId, at: session.updatedAt });
          if (archived && s.conversations[personaId] === sessionId) await openNext(personaId, sessionId);
          if (archived) toast("info", `Archived “${title}”`, undefined, { label: "Undo", run: () => void actions.archiveConversation(personaId, sessionId, false) });
          return true;
        } catch (e) {
          toast("error", errorMessage(e), "Conversation");
          return false;
        }
      },
      toggleList: (open) => dispatch({ type: "list", open: open ?? !stateRef.current.ui.listOpen }),
      setUiPrefs: (patch) => dispatch({ type: "uiPrefs", patch }),
      setMentions: (personaId, mentions) => dispatch({ type: "mentions", personaId, mentions }),
      openPalette: (open) => dispatch({ type: "palette", open }),
      askRewind: (sessionId, itemId) => dispatch({ type: "rewind.ask", sessionId, itemId }),
      rewind: async (sessionId, itemId, mode, opts) => {
        const personaId = stateRef.current.sessions[sessionId]?.personaId;
        try {
          const r = await api.rewind(sessionId, itemId, mode, opts?.overwriteEdits);
          if (personaId && mode !== "files" && opts?.toBox !== false) {
            dispatch({ type: "composer", personaId, text: r.text });
            dispatch({ type: "mentions", personaId, mentions: r.mentions ?? [] });
          }
          if (!opts?.quiet) {
            const files = r.restored.length ? `${r.restored.length} ${r.restored.length === 1 ? "file" : "files"} put back` : "";
            const lost = r.lost.length ? `${r.lost.length} changed by commands couldn't be put back` : "";
            const what = mode === "files" ? "Files rewound" : mode === "conversation" ? "Conversation rewound" : "Rewound";
            toast(r.lost.length ? "warn" : "success", [`${what}.`, [files, lost].filter(Boolean).join("; ")].filter(Boolean).join(" "));
          }
          // Said even for a quiet rewind (edit and resend): files you changed were left as they are.
          if (r.kept?.length) toast("info", `Kept your edits to ${r.kept.length === 1 ? r.kept[0] : `${r.kept.length} files`}; ${r.kept.length === 1 ? "it was" : "they were"} not rewound.`);
          return r;
        } catch (e) {
          toast("error", errorMessage(e), "Rewind");
          return null;
        }
      },
      forkFrom: async (personaId, sessionId, itemId) => {
        try {
          const fork = await api.forkSession(sessionId, itemId);
          const { draft, ...summary } = fork;
          dispatch({ type: "session.upsert", session: summary });
          await openConversation(personaId, summary.id);
          if (draft) {
            dispatch({ type: "composer", personaId, text: draft.text });
            dispatch({ type: "mentions", personaId, mentions: draft.mentions });
          }
          toast("success", `Forked to “${summary.title}”`);
          return true;
        } catch (e) {
          toast("error", errorMessage(e), "Fork");
          return false;
        }
      },
      startRename: (sessionId) => dispatch({ type: "rename.start", sessionId }),
      editQueued: async (sessionId, queuedId, text) => {
        try {
          dispatch({ type: "session.upsert", session: await api.editQueued(sessionId, queuedId, text) });
          return true;
        } catch (e) {
          reportError(e, "Not changed");
          return false;
        }
      },
      removeQueued: async (sessionId, queuedId) => {
        try {
          dispatch({ type: "session.upsert", session: await api.removeQueued(sessionId, queuedId) });
          return true;
        } catch (e) {
          reportError(e, "Not removed");
          return false;
        }
      },
      dismissRuleOrder: async () => {
        dispatch({ type: "ruleOrder", note: null });
        try {
          await api.dismissRuleOrderNote();
        } catch (e) {
          reportError(e);
        }
      },
      refreshEgress,
      refreshProviders,
      refreshModels,

      sendMessage: async (sessionId, text, attachmentIds, mode, mentions, pastes) => {
        try {
          await api.sendMessage(sessionId, text, attachmentIds, mode, mentions, pastes);
          return true;
        } catch (e) {
          reportError(e, "Message not sent");
          return false;
        }
      },
      interrupt: async (sessionId) => {
        // Stop drops what waited to be read: it goes back into an empty message box.
        const s = stateRef.current;
        const session = s.sessions[sessionId];
        const pending = session?.pending ?? [];
        if (session && pending.length && !(s.composer[session.personaId] ?? "").trim())
          dispatch({ type: "composer", personaId: session.personaId, text: pending.map((q) => q.text).join("\n\n") });
        try {
          await api.interrupt(sessionId);
        } catch (e) {
          reportError(e, "Stop failed");
        }
      },
      stopAgent: async (sessionId, agentId) => {
        try {
          await api.stopAgent(sessionId, agentId);
          return true;
        } catch (e) {
          reportError(e, agentId === "all" ? "Could not stop the agents" : "Could not stop the agent");
          return false;
        }
      },
      approve: async (sessionId, toolUseId, body) => {
        try {
          await api.approve(sessionId, toolUseId, body);
          return true;
        } catch (e) {
          reportError(e, "Decision not recorded");
          return false;
        }
      },
      removeAllowance: async (sessionId, rule) => {
        try {
          dispatch({ type: "session.upsert", session: await api.removeAllowance(sessionId, rule) });
        } catch (e) {
          reportError(e, "Could not remove allowance");
        }
      },
      resetAllowances: async (sessionId) => {
        try {
          dispatch({ type: "session.upsert", session: await api.resetAllowances(sessionId) });
        } catch (e) {
          reportError(e, "Could not reset allowances");
        }
      },
      setModel: async (sessionId, model) => {
        try {
          const session = await api.setModel(sessionId, model);
          dispatch({ type: "session.upsert", session });
          dispatch({ type: "seen", sessionId, at: session.updatedAt });
        } catch (e) {
          reportError(e, "Model not changed");
        }
      },

      saveConfig: async (personaId, view) => {
        const result = await api.saveConfig(personaId, view);
        dispatch({ type: "persona.upsert", persona: result.persona });
        return result;
      },
      createPersona: async (id, yaml) => {
        const persona = await api.createPersona(id, yaml);
        dispatch({ type: "persona.upsert", persona });
        dispatch({ type: "select.persona", id: persona.id });
        void loadConversation(persona.id);
        return persona;
      },
      putCredential: async (conn, name, body) => {
        const connection = await api.putCredential(conn, name, body);
        dispatch({ type: "connection.upsert", connection, changed: `${conn}/${name}` });
        return connection;
      },
      deleteCredential: async (conn, name) => {
        const res = await api.deleteCredential(conn, name);
        if ("name" in res) dispatch({ type: "connection.upsert", connection: res });
        else dispatch({ type: "connection.remove", name: conn });
      },
      setProviderKey: async (provider, value) => {
        await api.setProviderKey(provider, value);
        await refreshProviders();
        void refreshModels();
      },
      removeProviderKey: async (provider) => {
        await api.removeProviderKey(provider);
        await refreshProviders();
        void refreshModels();
      },
      connectionAction: async (conn, action) => {
        try {
          dispatch({ type: "connection.upsert", connection: await api.connectionAction(conn, action) });
          return true;
        } catch (e) {
          const what = { login: "Sign-in did not start", renew: "Renewal failed", cancel: "Could not cancel the sign-in", logout: "Sign-out failed" }[action];
          reportError(e, what);
          return false;
        }
      },
      dismissMigration: async () => {
        try {
          await api.dismissMigrationNote();
          dispatch({ type: "migration", note: null });
        } catch (e) {
          reportError(e, "Could not dismiss the note");
        }
      },
      rebuildRuntime: async () => {
        try {
          dispatch({ type: "runtime", runtime: await api.rebuildRuntime() });
        } catch (e) {
          reportError(e, "Rebuild failed");
        }
      },
      deletePersona: async (id) => {
        await api.deletePersona(id);
        dispatch({ type: "dock", dock: null });
        dispatch({ type: "personas", personas: await api.personas() });
      },
      prepareRuntime: async (kind) => {
        try {
          dispatch({ type: "runtime", runtime: await (kind === "setup" ? api.setupRuntime() : api.retryRuntime()) });
        } catch (e) {
          reportError(e, kind === "setup" ? "Could not set up Podman" : "Could not check Podman");
        }
      },
    };
    return { actions, loadAll, refreshGoals };
  }, []);

  // Streaming deltas are applied once per animation frame; any other event flushes them first so a
  // full replacement (item.updated, snapshot) never gets stale text appended after it.
  const deltaBuf = useRef<Array<{ sessionId: string; itemId: string; delta: string }>>([]);
  const deltaFrame = useRef<number | null>(null);
  const flushDeltas = () => {
    if (deltaFrame.current !== null) {
      cancelAnimationFrame(deltaFrame.current);
      deltaFrame.current = null;
    }
    if (deltaBuf.current.length === 0) return;
    const deltas = deltaBuf.current;
    deltaBuf.current = [];
    dispatch({ type: "item.deltas", deltas });
  };

  const onEvent = useRef<(ev: ServerEvent) => void>(() => {});
  onEvent.current = (ev: ServerEvent) => {
    if (ev.type === "item.output") {
      appendLive(ev.itemId, ev.text, ev.dropped);
      return;
    }
    if (ev.type === "item.delta") {
      const buf = deltaBuf.current;
      const last = buf[buf.length - 1];
      if (last && last.sessionId === ev.sessionId && last.itemId === ev.itemId) last.delta += ev.delta;
      else buf.push({ sessionId: ev.sessionId, itemId: ev.itemId, delta: ev.delta });
      if (deltaFrame.current === null) deltaFrame.current = requestAnimationFrame(flushDeltas);
      return;
    }
    flushDeltas();
    switch (ev.type) {
      case "hello":
        dispatch({ type: "server.version", version: ev.version ?? "older" });
        dispatch({ type: "runtime", runtime: ev.runtime });
        break;
      case "runtime.status":
        dispatch({ type: "runtime", runtime: ev.runtime });
        break;
      case "personas.updated":
        dispatch({ type: "personas", personas: ev.personas });
        break;
      case "connections.updated": {
        // Command connections renew on their own; only hand-edited (static) values are worth a toast.
        const known = [...ev.connections, ...stateRef.current.connections];
        const isStatic = (ref: string) => known.find((c) => c.name === ref.slice(0, ref.indexOf("/")))?.type !== "command";
        const changed = ev.changed.filter(isStatic);
        dispatch({ type: "connections", connections: ev.connections, changed });
        if (changed.length > 0) actions.toast("success", `${changed.join(", ")} reloaded, no restart`, "Connections");
        break;
      }
      case "session.updated":
        dispatch({ type: "session.upsert", session: ev.session });
        break;
      case "session.deleted":
        dispatch({ type: "session.remove", id: ev.sessionId });
        break;
      case "session.snapshot":
        dispatch({ type: "session.upsert", session: ev.session });
        dispatch({ type: "transcript.set", sessionId: ev.session.id, items: ev.items, earlier: ev.earlier, source: "ws", rev: ev.rev });
        // Only a reply to subscribe says what is running; other snapshots (a rewind) leave it be.
        if (ev.live) setLive(ev.live, ev.items.flatMap((it) => (it.kind === "tool_call" ? [it.id] : [])));
        break;
      case "session.unchanged":
        dispatch({ type: "session.upsert", session: ev.session });
        dispatch({ type: "transcript.live", sessionId: ev.session.id });
        setLive(ev.live ?? {}, (stateRef.current.transcripts[ev.session.id]?.items ?? []).flatMap((it) => (it.kind === "tool_call" ? [it.id] : [])));
        break;
      case "item.added":
      case "item.updated":
        if (ev.item.kind === "tool_call" && ev.item.status !== "running") dropLive(ev.item.id);
        dispatch({ type: "item.put", sessionId: ev.sessionId, item: ev.item, added: ev.type === "item.added" });
        break;
      case "egress":
        dispatch({ type: "egress.add", event: ev.event });
        break;
      case "approvals.updated":
        dispatch({ type: "approvals", approvals: ev.approvals });
        break;
      case "secrets.status":
        dispatch({ type: "secrets", error: ev.error });
        break;
      case "providers.updated":
        dispatch({ type: "providers", providers: ev.providers });
        break;
      case "usage.updated":
        dispatch({ type: "rev", which: "usageRev", personaId: ev.personaId });
        break;
      case "memory.updated":
        dispatch({ type: "rev", which: "memoryRev", personaId: ev.personaId });
        break;
      case "tracker.updated":
        dispatch({ type: "rev", which: "trackerRev", personaId: ev.personaId });
        break;
      case "triggers.updated":
        dispatch({ type: "rev", which: "triggersRev", personaId: ev.personaId });
        break;
      case "changes.updated":
        dispatch({ type: "rev", which: "changesRev", personaId: ev.sessionId });
        break;
      case "run.updated":
        dispatch({ type: "run.upsert", run: ev.run });
        break;
      case "run.step":
        dispatch({ type: "run.step", id: ev.runId });
        break;
      case "playbooks.updated":
        dispatch({ type: "playbooks.rev", personaId: ev.personaId });
        void refreshGoals();
        break;
    }
  };

  // Connection lifecycle
  useEffect(() => {
    const token = state.token;
    if (!token) {
      const t = window.setInterval(async () => {
        if (await probeToken()) window.location.reload();
      }, 3000);
      return () => window.clearInterval(t);
    }
    configureApi(token, (h: ApiHealth) => dispatch({ type: "server", server: h }));
    const socket = new EventSocket(wsUrl(token), {
      revOf: (id) => stateRef.current.transcripts[id]?.rev,
      onEvent: (ev) => onEvent.current(ev),
      onState: (ws) => {
        dispatch({ type: "ws", ws });
        if (ws.status === "closed") dispatch({ type: "transcripts.stale" });
      },
      onOpen: (reconnect) => {
        dispatch({ type: "server", server: "ok" });
        if (reconnect || loadFailed.current) void loadAll();
      },
    });
    socketRef.current = socket;
    const pid = stateRef.current.selectedPersonaId;
    socket.setSubscription(pid ? (stateRef.current.conversations[pid] ?? null) : null);
    socket.start();
    void loadAll();
    return () => {
      socket.stop();
      socketRef.current = null;
    };
  }, [state.token, actions, loadAll]);

  // Subscribe to the selected persona's conversation, or to the session of the run on screen.
  const runSession = state.runPage ? (state.runs[state.runPage]?.sessionId ?? null) : null;
  const currentSessionId = runSession ?? (state.selectedPersonaId ? (state.conversations[state.selectedPersonaId] ?? null) : null);
  useEffect(() => {
    socketRef.current?.setSubscription(currentSessionId);
  }, [currentSessionId]);

  // Make sure the selected persona's conversation is loaded (also after personas arrive).
  useEffect(() => {
    const pid = state.selectedPersonaId;
    if (state.loaded && pid && !state.conversations[pid] && !state.conversationError[pid]) void actions.loadConversation(pid);
  }, [state.loaded, state.selectedPersonaId, state.conversations, state.conversationError, actions]);

  useEffect(() => savePref(SELECTION_KEY, { id: state.selectedPersonaId }), [state.selectedPersonaId]);
  useEffect(() => savePref(PREFS_KEY, state.ui), [state.ui]);
  useEffect(() => {
    document.documentElement.dataset.textSize = state.ui.textSize;
    document.documentElement.dataset.highlight = state.ui.highlight ? "on" : "off";
  }, [state.ui.textSize, state.ui.highlight]);
  useEffect(() => {
    const t = window.setTimeout(() => savePref(SEEN_KEY, state.seen), 1000);
    return () => window.clearTimeout(t);
  }, [state.seen]);
  useEffect(() => {
    const t = window.setTimeout(() => savePref(COMPOSER_KEY, state.composer), 400);
    return () => window.clearTimeout(t);
  }, [state.composer]);
  useEffect(() => {
    const t = window.setTimeout(() => savePref(QUOTES_KEY, state.quotes), 400);
    return () => window.clearTimeout(t);
  }, [state.quotes]);
  useEffect(() => {
    const t = window.setTimeout(() => savePref(MENTIONS_KEY, state.mentions), 400);
    return () => window.clearTimeout(t);
  }, [state.mentions]);

  const value = useMemo(() => ({ store, actions }), [store, actions]);
  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

// ---------- Selectors ----------

export function useSelectedPersona(): PersonaSummary | null {
  const { state } = useStore();
  return state.personas.find((p) => p.id === state.selectedPersonaId) ?? null;
}

/** Runs that can't go on without the user, the longest wait first. A command's approval is in the approvals already. */
export function waitingRuns(s: State): RunSummary[] {
  return Object.values(s.runs)
    .filter((r) => r.need && r.need.kind !== "approval" && r.kind === "playbook" && r.origin.kind !== "playbook" && RUN_LIVE.includes(r.status))
    .sort((a, b) => a.need!.since.localeCompare(b.need!.since));
}

/** The run on screen, if any: what the header and shortcuts are about then. */
export const shownRun = (state: State): RunSummary | null => (state.runPage ? (state.runs[state.runPage] ?? null) : null);

/** The session whose changes are on screen: a run's own, the conversation's, or none where a goal is started. */
export function shownSessionId(state: State): string | undefined {
  if (state.runPage) return shownRun(state)?.sessionId;
  return state.newGoal || !state.selectedPersonaId ? undefined : state.conversations[state.selectedPersonaId];
}

export function conversationSession(state: State, personaId: string | null): SessionSummary | null {
  if (!personaId) return null;
  const sid = state.conversations[personaId];
  if (sid && state.sessions[sid]) return state.sessions[sid];
  // Before the conversation loads, use the newest known session for status hints.
  let best: SessionSummary | null = null;
  for (const s of Object.values(state.sessions)) {
    if (s.personaId === personaId && (!best || s.updatedAt > best.updatedAt)) best = s;
  }
  return best;
}

/** Every waiting tool call, oldest first. Derived from loaded transcripts when the server has no approvals feed. */
export function pendingApprovals(state: State): PendingApproval[] {
  if (state.approvals) return [...state.approvals].sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : 0));
  const out: PendingApproval[] = [];
  for (const [sessionId, t] of Object.entries(state.transcripts)) {
    const personaId = state.sessions[sessionId]?.personaId ?? "";
    for (const it of t.items) {
      if (it.kind === "tool_call" && it.status === "pending_approval") {
        out.push({
          sessionId,
          personaId,
          toolUseId: it.id,
          name: it.name,
          inputPreview: it.inputPreview,
          rule: it.approvalReason ?? "",
          since: it.ts,
        });
      }
    }
  }
  return out.sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : 0));
}

export function usePendingApprovals(): PendingApproval[] {
  const { state } = useStore();
  // The transcripts matter only without the server's list; reading them redraws with every streamed word.
  const derived = !state.approvals;
  return useMemo(() => pendingApprovals(state), [state.approvals, derived && state.transcripts, derived && state.sessions]); // eslint-disable-line react-hooks/exhaustive-deps
}

export function modelLabel(state: State, model: { provider: string; id: string }): string {
  const m = state.models?.find((x) => x.provider === model.provider && x.id === model.id);
  return m?.label ?? model.id;
}
