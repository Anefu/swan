import { RUN_LIVE, type PendingApproval, type PersonaSummary, type RunSummary, type SessionStatus, type SessionSummary, type Suggestion } from "@ph/shared";

/** When Swan shows OS notifications. */
export type NotifyWhen = "off" | "background" | "always";

export interface NotifySettings {
  when: NotifyWhen;
  needsYou: boolean;
  finished: boolean; // finished or failed
  suggestions: boolean; // a playbook's run suggests something (the suggestion inbox)
  sound: boolean; // when an agent is done
  badge: boolean; // count on the Dock icon of things waiting for you
}

export const DEFAULT_NOTIFY: NotifySettings = { when: "background", needsYou: true, finished: true, suggestions: true, sound: false, badge: true };

export type NotifyKind = "needs-you" | "finished" | "failed" | "suggestion";

/** Settings read from disk or sent by the page: unknown or wrong fields fall back to the defaults. */
export function parseNotifySettings(raw: unknown): NotifySettings {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const bool = (k: keyof NotifySettings) => (typeof o[k] === "boolean" ? (o[k] as boolean) : (DEFAULT_NOTIFY[k] as boolean));
  const when = o.when === "off" || o.when === "background" || o.when === "always" ? o.when : DEFAULT_NOTIFY.when;
  return { when, needsYou: bool("needsYou"), finished: bool("finished"), suggestions: bool("suggestions"), sound: bool("sound"), badge: bool("badge") };
}

/** Whether a notification of this kind shows now. `focused`: a Swan window has focus. */
export function shouldNotify(s: NotifySettings, kind: NotifyKind, focused: boolean): boolean {
  if (s.when === "off" || (s.when === "background" && focused)) return false;
  if (kind === "needs-you") return s.needsYou;
  if (kind === "suggestion") return s.suggestions;
  return s.finished;
}

/** The Dock badge: the number of things waiting for you, or nothing. */
export function badgeText(s: NotifySettings, waiting: number): string {
  return s.badge && waiting > 0 ? String(waiting) : "";
}

const PREVIEW_MAX = 120;

/**
 * "Allow" on a notification is offered only where allowing once is what the card's Allow does and the
 * notification shows the whole request: a tool call or network host whose preview fits on one line,
 * never a question (it needs an answer), a credential use (its card names more than the preview) or a
 * preview cut short.
 */
export function canAllowFromNotification(a: PendingApproval): boolean {
  if (a.name === "ask_user" || a.name === "credential_use") return false;
  const p = a.inputPreview ?? "";
  return p.length > 0 && p.length <= PREVIEW_MAX && !/[\n\r]/.test(p) && !p.endsWith("…") && !p.endsWith("...");
}

export interface Note {
  kind: NotifyKind;
  title: string;
  body: string;
  sessionId: string; // or a playbook run's id: the app opens its page
  /** For needs-you: the call it asks about. */
  approval?: PendingApproval;
}

const WORKING: SessionStatus[] = ["running", "awaiting_approval", "starting"];

/**
 * Turns the server's events into notifications: a call that starts waiting for you, and a
 * conversation that stops working (finished, or failed). What was already waiting or working when
 * the watcher (re)connected is not announced.
 */
export class NotifyState {
  private status = new Map<string, SessionStatus>();
  private titles = new Map<string, string>();
  private personas = new Map<string, string>();
  private waiting = new Set<string>();
  private seeded = false;
  approvals: PendingApproval[] = [];
  suggestions = 0; // open in the inbox
  private needs = new Map<string, string>(); // run id -> what it waits for you with (approvals are counted on their own)

  private goals = new Map<string, string>(); // a goal's session -> its title

  /** What the Dock icon counts. */
  get waitingCount() {
    return this.approvals.length + this.suggestions + this.needs.size;
  }

  personasUpdated(list: Pick<PersonaSummary, "id" | "name">[]) {
    for (const p of list) this.personas.set(p.id, p.name);
  }

  private personaName(id: string) {
    return this.personas.get(id) ?? "Swan";
  }

  /** On (re)connect: everything waiting now is known, not new. */
  reset(approvals: PendingApproval[] | null, suggestions = 0, runs: RunSummary[] = []) {
    this.needs = new Map(runs.flatMap((r) => (asks(r) ? [[r.id, r.need!.id] as const] : [])));
    for (const r of runs) if (r.goal) this.goals.set(r.sessionId, r.goal.title);
    this.suggestions = suggestions;
    this.status.clear();
    this.approvals = approvals ?? [];
    this.waiting = new Set(this.approvals.map(key));
    this.seeded = approvals !== null;
  }

  approvalsUpdated(list: PendingApproval[]): Note[] {
    const fresh = this.seeded ? list.filter((a) => !this.waiting.has(key(a))) : [];
    this.approvals = list;
    this.waiting = new Set(list.map(key));
    this.seeded = true;
    return fresh.map((a) => ({
      kind: "needs-you",
      title: this.goals.get(a.sessionId) ?? `${this.personaName(a.personaId)} needs you`,
      body: a.name === "ask_user" ? `Asks: ${a.inputPreview}` : a.inputPreview ? `${verb(a.name)} ${a.inputPreview}?` : `Wants to use ${a.name}`,
      sessionId: a.sessionId,
      approval: a,
    }));
  }

  sessionUpdated(s: SessionSummary): Note[] {
    const before = this.status.get(s.id);
    this.status.set(s.id, s.status);
    this.titles.set(s.id, s.title);
    // A run's own session: the run says when it finishes (runNotified).
    if (s.runId) return [];
    if (!before || !WORKING.includes(before) || WORKING.includes(s.status)) return [];
    const name = this.personaName(s.personaId);
    const what = s.title && s.title !== "New conversation" ? s.title : "";
    if (s.status === "error") return [{ kind: "failed", title: `${name} stopped with an error`, body: s.statusDetail || what || "Open the conversation to see why.", sessionId: s.id }];
    // Idle after starting is the sandbox being ready, not a turn ending.
    if (s.status === "idle" && before !== "starting") return [{ kind: "finished", title: `${name} finished`, body: what || "Done.", sessionId: s.id }];
    return []; // stopped: you stopped it
  }

  /** The open suggestions changed: one notification for each new one. */
  suggestionsUpdated(open: Suggestion[], added: Suggestion[] | undefined): Note[] {
    this.suggestions = open.length;
    return (added ?? []).map((s) => ({ kind: "suggestion", title: `${this.personaName(s.personaId)} suggests`, body: s.title, sessionId: s.runId }));
  }

  /** A run can't go on without you: ask(), its agent's question, stuck, or paused with an error. */
  runUpdated(r: RunSummary): Note[] {
    if (r.goal) this.goals.set(r.sessionId, r.goal.title);
    const before = this.needs.get(r.id);
    if (!asks(r)) {
      this.needs.delete(r.id);
      return [];
    }
    this.needs.set(r.id, r.need!.id);
    if (before === r.need!.id) return [];
    return [{ kind: "needs-you", title: r.goal?.title ?? `${this.personaName(r.personaId)} · ${r.playbook}`, body: r.need!.kind === "stuck" ? `Stuck: ${r.need!.what}` : r.need!.kind === "paused" ? `Paused: ${r.need!.what}` : r.need!.what, sessionId: r.id }];
  }

  /** A run's notify(), or its end. */
  runNotified(ev: { runId: string; personaId: string; playbook: string; text: string; title?: string; failed?: boolean }): Note[] {
    return [{ kind: ev.failed ? "failed" : "finished", title: ev.title ?? `${this.personaName(ev.personaId)} · ${ev.playbook}`, body: ev.text, sessionId: ev.runId }];
  }

  sessionDeleted(id: string) {
    this.status.delete(id);
    this.titles.delete(id);
  }
}

const asks = (r: RunSummary) => !!r.need && r.need.kind !== "approval" && RUN_LIVE.includes(r.status);

const key = (a: PendingApproval) => `${a.sessionId}\u0000${a.toolUseId}`;

function verb(name: string): string {
  if (name === "bash") return "Run";
  if (name === "network_access") return "Reach";
  if (name === "write_file" || name === "edit_file") return "Change";
  return `Use ${name}:`;
}
