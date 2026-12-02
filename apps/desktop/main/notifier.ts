import { promises as fs } from "node:fs";
import path from "node:path";
import { BrowserWindow, Notification, app } from "electron";
import type { PendingApproval, PersonaSummary, RunSummary, ServerEvent, Suggestion } from "@ph/shared";
import { type Note, type NotifySettings, NotifyState, badgeText, canAllowFromNotification, parseNotifySettings, shouldNotify } from "./notify.js";

type Api = { origin: string; token: string };

/**
 * OS notifications and the Dock badge. Watches the server over its own WebSocket, so it works while
 * the window is closed; it connects as a watcher, which the server never counts as the user being there.
 */
export class Notifier {
  settings: NotifySettings = parseNotifySettings(null);
  private state = new NotifyState();
  private ws: WebSocket | null = null;
  private api: Api | null = null;
  private retry: NodeJS.Timeout | null = null;
  private attempt = 0;
  private shown = new Set<Notification>(); // kept, or macOS drops their click handlers

  constructor(
    private file: string,
    private open: (sessionId: string) => void,
  ) {}

  async load() {
    try {
      this.settings = parseNotifySettings(JSON.parse(await fs.readFile(this.file, "utf8")));
    } catch {
      /* defaults */
    }
  }

  async save(raw: unknown): Promise<NotifySettings> {
    this.settings = parseNotifySettings(raw);
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file, JSON.stringify(this.settings, null, 2));
    this.badge();
    return this.settings;
  }

  connect(api: Api | null) {
    this.disconnect();
    this.api = api;
    this.attempt = 0;
    if (api) this.open_();
  }

  disconnect() {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.api = null;
    this.state.reset([]);
    this.badge();
  }

  private async get<T>(p: string): Promise<T | null> {
    if (!this.api) return null;
    try {
      const res = await fetch(`${this.api.origin}${p}`, { headers: { "x-ph-token": this.api.token } });
      return res.ok ? ((await res.json()) as T) : null;
    } catch {
      return null;
    }
  }

  private open_() {
    const api = this.api;
    if (!api) return;
    const url = `${api.origin.replace(/^http/, "ws")}/api/ws?token=${encodeURIComponent(api.token)}&presence=none`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      return this.again();
    }
    this.ws = ws;
    this.state.reset(null);
    ws.addEventListener("open", () => {
      this.attempt = 0;
      void Promise.all([this.get<PendingApproval[]>("/api/approvals"), this.get<PersonaSummary[]>("/api/personas"), this.get<Suggestion[]>("/api/suggestions"), this.get<RunSummary[]>("/api/runs")]).then(([approvals, personas, suggestions, runs]) => {
        if (this.ws !== ws) return;
        if (personas) this.state.personasUpdated(personas);
        this.state.reset(approvals, suggestions?.length, runs ?? []);
        this.badge();
      });
    });
    ws.addEventListener("message", (m) => {
      if (this.ws !== ws) return;
      let ev: ServerEvent;
      try {
        ev = JSON.parse(String(m.data)) as ServerEvent;
      } catch {
        return;
      }
      this.event(ev);
    });
    ws.addEventListener("close", () => {
      if (this.ws === ws) this.again();
    });
  }

  private again() {
    this.ws = null;
    if (!this.api || this.retry) return;
    const delay = Math.min(30_000, 1000 * 2 ** this.attempt++);
    this.retry = setTimeout(() => {
      this.retry = null;
      this.open_();
    }, delay);
    this.retry.unref?.();
  }

  private event(ev: ServerEvent) {
    switch (ev.type) {
      case "personas.updated":
        return this.state.personasUpdated(ev.personas);
      case "approvals.updated":
        this.show(this.state.approvalsUpdated(ev.approvals));
        return this.badge();
      case "session.updated":
        return this.show(this.state.sessionUpdated(ev.session));
      case "session.deleted":
        return this.state.sessionDeleted(ev.sessionId);
      case "suggestions.updated":
        this.show(this.state.suggestionsUpdated(ev.suggestions, ev.added));
        return this.badge();
      case "run.updated":
        this.show(this.state.runUpdated(ev.run));
        return this.badge();
      case "run.notified":
        return this.show(this.state.runNotified(ev));
    }
  }

  private badge() {
    const n = this.api ? this.state.waitingCount : 0;
    app.dock?.setBadge(badgeText(this.settings, n));
  }

  private show(notes: Note[]) {
    if (!Notification.isSupported()) return;
    const focused = BrowserWindow.getFocusedWindow() !== null;
    for (const note of notes) {
      if (!shouldNotify(this.settings, note.kind, focused)) continue;
      const allow = note.approval && canAllowFromNotification(note.approval) ? note.approval : null;
      const n = new Notification({
        title: note.title,
        body: note.body,
        silent: !(this.settings.sound && (note.kind === "finished" || note.kind === "failed")),
        ...(allow ? { actions: [{ type: "button" as const, text: "Allow" }], closeButtonText: "Later" } : {}),
      });
      const done = () => this.shown.delete(n);
      n.on("click", () => {
        done();
        this.open(note.sessionId);
      });
      n.on("action", (_e, index) => {
        done();
        if (allow && index === 0) void this.allow(allow);
        else this.open(note.sessionId);
      });
      n.on("close", done);
      this.shown.add(n);
      n.show();
    }
  }

  /** Allow once, as the card's Allow does, if the call still waits; otherwise open the conversation. */
  private async allow(a: PendingApproval) {
    const still = this.state.approvals.some((x) => x.sessionId === a.sessionId && x.toolUseId === a.toolUseId);
    if (!still || !this.api) return this.open(a.sessionId);
    try {
      const res = await fetch(`${this.api.origin}/api/sessions/${encodeURIComponent(a.sessionId)}/approvals/${encodeURIComponent(a.toolUseId)}`, {
        method: "POST",
        headers: { "x-ph-token": this.api.token, "content-type": "application/json" },
        body: JSON.stringify({ decision: "allow" }),
      });
      if (!res.ok) this.open(a.sessionId);
    } catch {
      this.open(a.sessionId);
    }
  }
}
