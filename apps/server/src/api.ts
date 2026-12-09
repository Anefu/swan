import { timingSafeEqual } from "node:crypto";
import { promises as fs, realpathSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import type { AttachmentMeta, ApprovalBody, PasteSpan, ChangesScope, ChatItem, LiveOutput, Mention, SessionSummary, UndoResult, ClientMessage, CredentialUpsert, FileEntry, MemoryType, PersonaConfigView, PersonaImportChoices, ServerEvent, TrackStatus } from "@ph/shared";
import type { AttachmentStore } from "./attachments.js";
import type { ConnectionManager } from "./connections/manager.js";
import { dismissMigrationNote, readMigrationNote } from "./connections/migrate.js";
import type { ModelCatalog } from "./catalog.js";
import type { MemoryStore } from "./memory.js";
import type { UsageLedger } from "./usage.js";
import type { ProviderRegistry } from "./agent/providers.js";
import type { SessionManager } from "./agent/session.js";
import { ModelChoiceSchema, PERSONA_ID, type PersonaStore } from "./personas.js";
import type { EgressProxy } from "./proxy/egress.js";
import { inWorkspace } from "./sandbox/layout.js";
import type { SandboxRuntime } from "./sandbox/runtime.js";
import type { SecretStore } from "./secrets.js";
import type { Settings } from "./settings.js";
import type { SkillRegistry } from "./skills.js";
import { builtinTools, skillTool } from "./agent/tools.js";
import { AnswerSchema } from "./agent/ask-user.js";
import type { DiffStore } from "./diffs.js";
import { toHost, type SnapshotStore } from "./snapshots.js";
import type { MentionIndex } from "./mentions.js";
import { shadowedRules } from "./agent/permissions.js";
import { TRACK_STATUSES, type TrackerStore } from "./tracker.js";
import type { TriggerManager } from "./triggers.js";
import { PermissionPolicy } from "./agent/permissions.js";
import { dismissRuleOrderNote, ruleOrderNote } from "./agent/rule-order.js";
import { errMsg, log } from "./util.js";
import { exportPersona, importPersona, previewImport } from "./persona-share.js";
import type { PlaybookLibrary } from "./playbooks/library.js";
import { RunRefused, type RunManager } from "./playbooks/manager.js";

export interface ApiDeps {
  version: string;
  settings: Settings;
  token: string;
  secrets: SecretStore;
  connections: ConnectionManager;
  personas: PersonaStore;
  skills: SkillRegistry;
  runtime: SandboxRuntime;
  proxy: EgressProxy;
  providers: ProviderRegistry;
  sessions: SessionManager;
  memory: MemoryStore;
  usage: UsageLedger;
  catalog: ModelCatalog;
  attachments: AttachmentStore;
  tracker: TrackerStore;
  triggers: TriggerManager;
  diffs: DiffStore;
  snapshots: SnapshotStore;
  mentions: MentionIndex;
  playbooks: PlaybookLibrary;
  runs: RunManager;
}

/** Mentions sent with a message, checked: a few kinds, short labels. */
/** The pasted parts of a message: at most 20 spans of whole characters. */
function pastesOf(v: unknown): PasteSpan[] {
  if (!Array.isArray(v)) return [];
  return v.slice(0, 20).flatMap((p): PasteSpan[] => {
    const { at, length } = (p ?? {}) as Record<string, unknown>;
    return Number.isInteger(at) && Number.isInteger(length) && (at as number) >= 0 && (length as number) > 0 ? [{ at: at as number, length: length as number }] : [];
  });
}

function mentionsOf(v: unknown): Mention[] {
  if (!Array.isArray(v)) return [];
  return v.slice(0, 20).flatMap((m): Mention[] => {
    if (!m || typeof m !== "object") return [];
    const { kind, path: p, id, label } = m as Record<string, unknown>;
    if (kind !== "file" && kind !== "folder" && kind !== "conversation") return [];
    const l = typeof label === "string" ? label.slice(0, 300) : "";
    if (kind === "conversation") return typeof id === "string" ? [{ kind, id, label: l }] : [];
    return typeof p === "string" && p.startsWith("/") ? [{ kind, path: p, label: l }] : [];
  });
}

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
// The desktop app's own pages (swan://app), or a local page in development (Vite on localhost).
const LOCAL_ORIGIN = /^(https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?|swan:\/\/app)$/i;

/** DNS-rebinding guard: only requests addressed to a loopback name. */
export const hostAllowed = (host: string | undefined) => LOCAL_HOST.test(host ?? "");
/** CSRF guard: browsers send Origin, and only Swan's own pages may call the API. */
export const originAllowed = (origin: string | undefined) => origin === undefined || LOCAL_ORIGIN.test(origin);

/**
 * DNS-rebinding and CSRF guard, and the token for everything except the plain notice at "/".
 * The router decodes the path before matching (`/%61pi/…` is `/api/…`), so the token check can't
 * look at the raw URL to decide what is API: it applies to every request but one.
 */
export function requestGuard(token: string) {
  const want = Buffer.from(token);
  const tokenOk = (t: unknown) => {
    if (typeof t !== "string") return false;
    const got = Buffer.from(t);
    return got.length === want.length && timingSafeEqual(got, want);
  };
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!hostAllowed(req.headers.host)) return reply.code(403).send({ error: "forbidden host" });
    if (!originAllowed(req.headers.origin)) return reply.code(403).send({ error: "forbidden origin" });
    const [pathname, query = ""] = req.url.split("?", 2);
    if (req.method === "GET" && pathname === "/") return;
    const t = req.headers["x-ph-token"] ?? new URLSearchParams(query).get("token");
    if (!tokenOk(t)) return reply.code(401).send({ error: "missing or invalid token" });
  };
}

/** Fans server events out to WebSocket clients; item-level events only to subscribers. */
type Transcribed = { summary: SessionSummary; itemsRev: string; itemsPage(before?: string): { items: ChatItem[]; earlier: number }; liveOutput(): Record<string, LiveOutput> };

/**
 * The reply to a client that subscribes: the conversation, without its transcript if `have` says it has this one.
 * A transcript is its latest page; `earlier` says how many events come before it, for the client to ask for.
 */
export function subscribed(s: Transcribed, have?: string): ServerEvent {
  const live = s.liveOutput();
  if (have === s.itemsRev) return { type: "session.unchanged", session: s.summary, live };
  const page = s.itemsPage();
  return { type: "session.snapshot", session: s.summary, items: page.items, earlier: page.earlier, rev: s.itemsRev, live };
}

/** A conversation for the REST client: its latest page of events. */
const opened = (s: Transcribed) => {
  const page = s.itemsPage();
  return { session: s.summary, items: page.items, earlier: page.earlier, rev: s.itemsRev };
};

export class Hub {
  private clients = new Set<{ ws: WebSocket; subs: Set<string>; window: boolean }>();
  /** Called with the number of connected windows whenever it changes. */
  onPresence?: (windows: number) => void;
  private windows() {
    let n = 0;
    for (const c of this.clients) if (c.window) n++;
    return n;
  }
  /**
   * `window: false` is a client that only watches, such as the app's notifier, which stays connected
   * while the window is closed: it never counts as the user being there.
   */
  add(ws: WebSocket, window = true) {
    const c = { ws, subs: new Set<string>(), window };
    this.clients.add(c);
    if (window) this.onPresence?.(this.windows());
    ws.on("close", () => {
      this.clients.delete(c);
      if (window) this.onPresence?.(this.windows());
    });
    return c;
  }
  broadcast = (ev: ServerEvent) => {
    const scoped = ev.type.startsWith("item.") ? (ev as { sessionId: string }).sessionId : null;
    const data = JSON.stringify(ev);
    for (const c of this.clients) {
      if (scoped && !c.subs.has(scoped)) continue;
      if (c.ws.readyState === c.ws.OPEN) c.ws.send(data);
    }
  };
}

export async function startApi(d: ApiDeps, hub: Hub) {
  const app = Fastify({ logger: false, bodyLimit: 30 * 1024 * 1024 }); // base64 attachments up to 20 MB
  await app.register(websocket);
  // Accept an empty JSON body (clients often send the header on bodiless POSTs).
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    if (!body) return done(null, {});
    try {
      done(null, JSON.parse(body as string));
    } catch {
      done(new HttpError(400, "invalid JSON body"), undefined);
    }
  });

  app.addHook("onRequest", requestGuard(d.token));

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    const code = err.statusCode && err.statusCode >= 400 ? err.statusCode : 400;
    if (code >= 500) log.error("api", err.message);
    reply.code(code).send({ error: err.message });
  });

  const persona = (id: string) => {
    const p = d.personas.get(id);
    if (!p) throw new HttpError(404, `persona "${id}" not found`);
    return p;
  };
  const session = (id: string) => {
    const s = d.sessions.get(id);
    if (!s) throw new HttpError(404, `session "${id}" not found`);
    return s;
  };
  type P<T = Record<string, string>> = FastifyRequest<{ Params: T }>;

  // ----- runtime / providers -----
  app.get("/api/runtime", async () => d.runtime.status);
  app.post("/api/runtime/retry", async () => {
    void d.runtime.init();
    return d.runtime.status;
  });
  app.post("/api/runtime/setup", async () => {
    void d.runtime.setupMachine();
    return d.runtime.status;
  });
  app.post("/api/runtime/rebuild", async () => {
    void d.runtime.rebuild();
    return d.runtime.status;
  });
  app.get("/api/providers", async () => d.providers.status());
  app.get("/api/providers/:name/models", async (req: P<{ name: string }>) => {
    if (d.settings.providers[req.params.name]?.type !== "copilot") throw new HttpError(400, "model listing is available for copilot providers");
    return d.providers.listModels(req.params.name);
  });

  // ----- personas -----
  app.get("/api/personas", async () => d.personas.list().map((p) => d.personas.summary(p)));
  app.post("/api/personas", async (req: FastifyRequest<{ Body: { id: string; yaml: string } }>) => {
    const { id, yaml } = req.body ?? ({} as { id: string; yaml: string });
    if (!PERSONA_ID.test(id ?? "")) throw new HttpError(400, "id must be lowercase letters, digits and dashes");
    return d.personas.summary(await d.personas.save(id, yaml, { create: true }));
  });
  app.get("/api/personas/:id/source", async (req: P) => {
    const p = persona(req.params.id);
    return { id: p.id, yaml: p.yaml };
  });
  app.put("/api/personas/:id/source", async (req: FastifyRequest<{ Params: { id: string }; Body: { yaml: string } }>) => {
    persona(req.params.id);
    return d.personas.summary(await d.personas.save(req.params.id, req.body?.yaml ?? ""));
  });
  // Sharing: a file with no secret values; importing is previewed, and saves only with the user's choices.
  app.get("/api/personas/:id/export", async (req: FastifyRequest<{ Params: { id: string }; Querystring: { skills?: string } }>, reply) => {
    persona(req.params.id);
    const skills = (req.query.skills ?? "").split(",").filter(Boolean);
    const text = await exportPersona(d, req.params.id, skills).catch((e) => {
      throw new HttpError(400, errMsg(e));
    });
    return reply
      .header("content-type", "application/octet-stream")
      .header("content-disposition", `attachment; filename="${req.params.id}.swan-persona.yaml"`)
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .send(text);
  });
  app.post("/api/personas/import/preview", async (req: FastifyRequest<{ Body: { text?: string } }>) =>
    previewImport(d, req.body?.text ?? "").catch((e) => {
      throw new HttpError(400, errMsg(e));
    }),
  );
  app.post("/api/personas/import", async (req: FastifyRequest<{ Body: { text?: string; choices?: PersonaImportChoices } }>) => {
    if (!req.body?.choices) throw new HttpError(400, "choices are required");
    return importPersona(d, req.body.text ?? "", req.body.choices).catch((e) => {
      throw new HttpError(400, errMsg(e));
    });
  });
  // What belongs to the persona goes with it (its conversation stops first); its folders are the user's.
  app.delete("/api/personas/:id", async (req: P) => {
    persona(req.params.id);
    // Its runs stop first; their sessions go with the conversations, and its playbooks with the file.
    d.runs.stopAll(req.params.id);
    for (const s of d.sessions.list(req.params.id, true)) await d.sessions.remove(s.id, true);
    await d.playbooks.removePersona(req.params.id);
    await d.memory.removePersona(req.params.id);
    await d.tracker.removePersona(req.params.id);
    await d.personas.remove(req.params.id);
    return { ok: true };
  });
  // A persona file changed outside Swan (workspace mode): review, then accept or discard.
  app.get("/api/personas/:id/outside-change", async (req: P) => {
    persona(req.params.id);
    return d.personas.outsideChange(req.params.id);
  });
  app.post("/api/personas/:id/outside-change", async (req: FastifyRequest<{ Params: { id: string }; Body: { action?: unknown; hash?: unknown } }>) => {
    persona(req.params.id);
    const action = req.body?.action;
    if (action !== "accept" && action !== "discard") throw new HttpError(400, "action must be accept or discard");
    try {
      await d.personas.settleOutsideChange(req.params.id, action, typeof req.body?.hash === "string" ? req.body.hash : undefined);
    } catch (e) {
      throw new HttpError(409, errMsg(e));
    }
    return d.personas.summary(d.personas.get(req.params.id)!);
  });
  app.get("/api/personas/:id/tracker", async (req: P) => {
    persona(req.params.id);
    const items = await d.tracker.list(req.params.id);
    const at = d.sessions.conversationsOf(req.params.id, items.flatMap((i) => i.itemId ?? []));
    return items.map((i) => ({ ...i, ...(i.itemId && at.has(i.itemId) ? { sessionId: at.get(i.itemId) } : {}) }));
  });
  app.post("/api/personas/:id/tracker", async (req: FastifyRequest<{ Params: { id: string }; Body: { url?: string; title?: string; kind?: string; status?: TrackStatus; note?: string } }>) => {
    persona(req.params.id);
    const b = req.body ?? {};
    if (b.status && !TRACK_STATUSES.includes(b.status)) throw new HttpError(400, "unknown status");
    try {
      new URL(b.url ?? "");
    } catch {
      throw new HttpError(400, "enter the item's full URL, starting with https://");
    }
    return (await d.tracker.track(req.params.id, { url: b.url!, title: b.title, kind: b.kind, status: b.status, note: b.note }, "user")).item;
  });
  app.delete("/api/personas/:id/tracker", async (req: FastifyRequest<{ Params: { id: string }; Querystring: { url?: string } }>) => {
    persona(req.params.id);
    return { removed: await d.tracker.remove(req.params.id, req.query.url ?? "") };
  });
  app.get("/api/personas/:id/triggers", async (req: P) => {
    persona(req.params.id);
    return d.triggers.info(req.params.id);
  });
  app.post("/api/personas/:id/triggers/pause", async (req: FastifyRequest<{ Params: { id: string }; Body: { paused?: boolean } }>) => {
    persona(req.params.id);
    await d.triggers.setPaused(req.params.id, !!req.body?.paused);
    return d.triggers.info(req.params.id);
  });
  app.post("/api/personas/:id/triggers/:name/:action", async (req: FastifyRequest<{ Params: { id: string; name: string; action: string } }>) => {
    persona(req.params.id);
    const { id, name, action } = req.params;
    try {
      if (action === "test") return await d.triggers.test(id, name);
      if (action === "run") {
        await d.triggers.runNow(id, name);
        return d.triggers.info(id);
      }
    } catch (e) {
      throw new HttpError(400, errMsg(e));
    }
    throw new HttpError(404, `unknown action ${action}`);
  });
  // ----- playbooks and runs -----
  app.get("/api/playbooks", async (req: FastifyRequest<{ Querystring: { personaId?: string } }>) => {
    if (req.query.personaId) persona(req.query.personaId);
    return d.playbooks.list(req.query.personaId);
  });
  const pbName = (name: string) => {
    if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(name)) throw new HttpError(400, "A playbook's name is lowercase letters, digits and dashes.");
    return name;
  };
  app.get("/api/personas/:id/playbooks/:name", async (req: P<{ id: string; name: string }>) => {
    persona(req.params.id);
    try {
      return await d.playbooks.source(req.params.id, pbName(req.params.name));
    } catch (e) {
      throw new HttpError(404, errMsg(e));
    }
  });
  app.put("/api/personas/:id/playbooks/:name", async (req: FastifyRequest<{ Params: { id: string; name: string }; Body: { source?: unknown } }>) => {
    persona(req.params.id);
    if (typeof req.body?.source !== "string" || req.body.source.length > 500_000) throw new HttpError(400, "source must be the playbook's text (at most 500 KB)");
    try {
      return await d.playbooks.save(req.params.id, pbName(req.params.name), req.body.source);
    } catch (e) {
      throw new HttpError(400, errMsg(e));
    }
  });
  app.delete("/api/personas/:id/playbooks/:name", async (req: P<{ id: string; name: string }>) => {
    persona(req.params.id);
    try {
      await d.playbooks.remove(req.params.id, pbName(req.params.name));
    } catch (e) {
      throw new HttpError(400, errMsg(e));
    }
    return { ok: true };
  });
  app.post("/api/personas/:id/playbooks/:name/approve", async (req: FastifyRequest<{ Params: { id: string; name: string }; Body: { hash?: unknown } }>) => {
    persona(req.params.id);
    if (typeof req.body?.hash !== "string") throw new HttpError(400, "hash: the version you reviewed");
    try {
      return await d.playbooks.approveFile(req.params.id, pbName(req.params.name), req.body.hash);
    } catch (e) {
      throw new HttpError(409, errMsg(e));
    }
  });
  app.post("/api/personas/:id/playbooks/:name/run", async (req: FastifyRequest<{ Params: { id: string; name: string }; Body: { inputs?: unknown; sessionId?: unknown } }>) => {
    persona(req.params.id);
    const inputs = req.body?.inputs ?? {};
    if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) throw new HttpError(400, "inputs must be an object");
    const from = typeof req.body?.sessionId === "string" ? d.sessions.get(req.body.sessionId) : undefined;
    try {
      return await d.runs.start(req.params.id, pbName(req.params.name), inputs as Record<string, unknown>, {
        kind: "hand",
        label: from ? `you, from ${JSON.stringify(from.summary.title)}` : "you",
        ...(from && from.personaId === req.params.id && !from.summary.runId ? { sessionId: from.id } : {}),
      });
    } catch (e) {
      throw new HttpError(e instanceof RunRefused ? 409 : 400, errMsg(e));
    }
  });
  app.get("/api/runs", async (req: FastifyRequest<{ Querystring: { personaId?: string; all?: string } }>) => d.runs.list({ personaId: req.query.personaId, all: req.query.all === "1" }));
  app.get("/api/runs/:id", async (req: P) => {
    try {
      return await d.runs.detail(req.params.id);
    } catch (e) {
      throw new HttpError(404, errMsg(e));
    }
  });
  // ----- goals: what the user says to a run -----
  app.post("/api/runs/:id/reply", async (req: FastifyRequest<{ Params: { id: string }; Body: { need?: unknown; option?: unknown; comment?: unknown } }>) => {
    const { need, option, comment } = req.body ?? {};
    if (typeof need !== "string") throw new HttpError(400, "need: the id of what it waits for");
    if (option !== undefined && typeof option !== "string") throw new HttpError(400, "option must be text");
    if (comment !== undefined && typeof comment !== "string") throw new HttpError(400, "comment must be text");
    try {
      return d.runs.reply(req.params.id, need, { option, comment });
    } catch (e) {
      throw new HttpError(409, errMsg(e));
    }
  });
  app.post("/api/runs/:id/comment", async (req: FastifyRequest<{ Params: { id: string }; Body: { text?: unknown } }>) => {
    if (typeof req.body?.text !== "string") throw new HttpError(400, "text: what you want to say");
    try {
      return await d.runs.comment(req.params.id, req.body.text);
    } catch (e) {
      throw new HttpError(409, errMsg(e));
    }
  });
  app.put("/api/runs/:id/stages", async (req: FastifyRequest<{ Params: { id: string }; Body: { stages?: unknown } }>) => {
    const s = req.body?.stages;
    if (!Array.isArray(s) || s.length > 20 || s.some((x) => typeof x !== "string")) throw new HttpError(400, "stages: the names of the stages still to do (at most 20)");
    try {
      return d.runs.setStages(req.params.id, s as string[]);
    } catch (e) {
      throw new HttpError(409, errMsg(e));
    }
  });
  app.post("/api/runs/:id/changes", async (req: P) => {
    try {
      return { diff: await d.runs.changes(req.params.id) };
    } catch (e) {
      throw new HttpError(409, errMsg(e));
    }
  });
  app.delete("/api/runs/:id/checkout", async (req: P) => {
    try {
      return await d.runs.removeCheckout(req.params.id);
    } catch (e) {
      throw new HttpError(409, errMsg(e));
    }
  });
  app.post("/api/runs/:id/:action", async (req: P<{ id: string; action: string }>) => {
    if (!["pause", "resume", "stop", "wake"].includes(req.params.action)) throw new HttpError(404, `unknown action ${req.params.action}`);
    try {
      return d.runs.control(req.params.id, req.params.action);
    } catch (e) {
      throw new HttpError(409, errMsg(e));
    }
  });
  app.put("/api/runs/:id/state", async (req: FastifyRequest<{ Params: { id: string }; Body: { state?: unknown } }>) => {
    const st = req.body?.state;
    if (!st || typeof st !== "object" || Array.isArray(st)) throw new HttpError(400, "state must be an object");
    try {
      return await d.runs.editState(req.params.id, st as Record<string, unknown>);
    } catch (e) {
      throw new HttpError(400, errMsg(e));
    }
  });

  app.get("/api/personas/:id/tools", async (req: P) => {
    const cfg = persona(req.params.id).config;
    const policy = new PermissionPolicy(cfg?.permissions ?? { default: "ask", allow: [], ask: [], deny: [] }, []);
    return [...builtinTools(), ...(cfg?.skills.length ? [skillTool()] : [])].map((t) => ({
      name: t.name,
      source: t.source,
      description: t.description,
      permission: policy.describe(t),
    }));
  });

  // Host-side browsing of a persona's mounted folders, addressed by sandbox path.
  const resolveSandboxPath = (personaId: string, sandboxPath: string) => {
    const p = persona(personaId);
    const norm = path.posix.normalize(sandboxPath || "/workspace");
    const mount = p.folders.find((f) => norm === f.mountPath || norm.startsWith(f.mountPath + "/"));
    if (!mount) return { p, norm, host: null as string | null };
    const host = path.join(mount.hostPath, path.posix.relative(mount.mountPath, norm));
    let real: string;
    try {
      real = realpathSync(host);
    } catch {
      throw new HttpError(404, "no such file");
    }
    const rel = path.relative(mount.hostPath, real);
    if (rel.startsWith("..") || path.isAbsolute(rel)) throw new HttpError(403, "path escapes the mounted folder");
    return { p, norm, host: real };
  };
  app.get("/api/personas/:id/files", async (req: FastifyRequest<{ Params: { id: string }; Querystring: { path?: string } }>) => {
    const { p, norm, host } = resolveSandboxPath(req.params.id, req.query.path ?? "/workspace");
    if (!host) {
      const entries: FileEntry[] = p.folders
        // The top level lists every folder; in a workspace they are at their real paths, not under /workspace.
        .filter((f) => path.posix.dirname(f.mountPath) === norm || (norm === "/workspace" && (inWorkspace() || f.mountPath.startsWith("/workspace/"))))
        .map((f) => ({ name: path.posix.basename(f.mountPath), path: f.mountPath, type: "dir" as const, size: 0 }));
      return { path: norm, entries };
    }
    const dirents = await fs.readdir(host, { withFileTypes: true });
    const entries: FileEntry[] = [];
    for (const de of dirents.slice(0, 2000)) {
      if (de.name === ".git" || de.name === "node_modules" || de.name === ".DS_Store") continue;
      const st = await fs.stat(path.join(host, de.name)).catch(() => null);
      if (!st) continue;
      entries.push({ name: de.name, path: path.posix.join(norm, de.name), type: st.isDirectory() ? "dir" : "file", size: st.size });
    }
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
    return { path: norm, entries };
  });
  app.get("/api/personas/:id/file", async (req: FastifyRequest<{ Params: { id: string }; Querystring: { path?: string } }>) => {
    const { norm, host } = resolveSandboxPath(req.params.id, req.query.path ?? "");
    if (!host) throw new HttpError(404, "not inside a mounted folder");
    const st = await fs.stat(host);
    if (!st.isFile()) throw new HttpError(400, "not a file");
    const max = 512 * 1024;
    const fh = await fs.open(host, "r");
    try {
      const buf = Buffer.alloc(Math.min(max, st.size));
      await fh.read(buf, 0, buf.length, 0);
      const binary = buf.includes(0);
      return { path: norm, content: binary ? `(binary file, ${st.size} bytes)` : buf.toString("utf8"), truncated: st.size > max };
    } finally {
      await fh.close();
    }
  });

  // ----- skills / connections -----
  app.get("/api/skills", async () => d.skills.list());
  const connection = (name: string) => {
    const c = d.connections.status().find((x) => x.name === name);
    if (!c) throw new HttpError(404, `connection "${name}" not found`);
    return c;
  };
  app.get("/api/connections", async () => d.connections.status());
  app.get("/api/connections/migration", async () => readMigrationNote());
  app.delete("/api/connections/migration", async () => {
    await dismissMigrationNote();
    return { ok: true };
  });
  app.get("/api/rule-order-note", async () =>
    ruleOrderNote(d.personas.list().flatMap((p) => (p.config ? [{ id: p.id, name: p.config.name ?? p.id, permissions: p.config.permissions }] : []))),
  );
  app.delete("/api/rule-order-note", async () => {
    await dismissRuleOrderNote();
    return { ok: true };
  });
  app.put("/api/connections/:conn/credentials/:name", async (req: FastifyRequest<{ Params: { conn: string; name: string }; Body: CredentialUpsert }>) => {
    try {
      await d.connections.upsertStatic(req.params.conn, req.params.name, req.body ?? {});
    } catch (e) {
      throw new HttpError(400, e instanceof Error ? e.message : String(e));
    }
    return connection(req.params.conn);
  });
  app.delete("/api/connections/:conn/credentials/:name", async (req: P<{ conn: string; name: string }>) => {
    await d.connections.removeStatic(req.params.conn, req.params.name);
    return d.connections.status().find((x) => x.name === req.params.conn) ?? { ok: true };
  });
  app.post("/api/connections/:conn/:action", async (req: P<{ conn: string; action: string }>) => {
    const c = connection(req.params.conn);
    if (c.type !== "command") throw new HttpError(400, `${c.name} is a static connection`);
    const { action } = req.params;
    if (action === "login") d.connections.login(c.name).catch((e) => log.warn("connections", `${c.name} login: ${e instanceof Error ? e.message : e}`));
    else if (action === "renew") await d.connections.renew(c.name);
    else if (action === "cancel") d.connections.cancel(c.name);
    else if (action === "logout") d.connections.logout(c.name);
    else throw new HttpError(404, `unknown action ${action}`);
    return connection(c.name);
  });

  app.get("/api/secrets/status", async () => ({ error: d.secrets.error }));

  // Model-provider keys: host-side only, never a connection.
  const providerKey = (name: string) => {
    const cfg = d.settings.providers[name];
    const key = cfg?.apiKeySecret ?? (cfg?.type === "copilot" ? "COPILOT_GITHUB_TOKEN" : undefined);
    if (!key) throw new HttpError(404, `provider "${name}" has no key`);
    return key;
  };
  app.put("/api/providers/:name/key", async (req: FastifyRequest<{ Params: { name: string }; Body: { value?: string } }>) => {
    const value = req.body?.value?.trim();
    if (!value) throw new HttpError(400, "value is required");
    await d.secrets.setValue(providerKey(req.params.name), value);
    return d.providers.status().find((p) => p.name === req.params.name);
  });
  app.delete("/api/providers/:name/key", async (req: P<{ name: string }>) => {
    await d.secrets.remove(providerKey(req.params.name));
    return { ok: true };
  });

  // ----- sessions -----
  app.get("/api/sessions", async (req: FastifyRequest<{ Querystring: { personaId?: string } }>) => d.sessions.list(req.query.personaId));
  app.post("/api/sessions", async (req: FastifyRequest<{ Body: { personaId: string; title?: string } }>) => {
    const p = persona(req.body?.personaId ?? "");
    if (!p.config) throw new HttpError(400, `persona "${p.id}" is invalid: ${p.errors.join("; ")}`);
    return d.sessions.create(p.id, req.body.title).summary;
  });
  app.get("/api/sessions/:id", async (req: P) => opened(session(req.params.id)));
  // Earlier events, a page at a time: those before the item `before`.
  app.get("/api/sessions/:id/items", async (req: FastifyRequest<{ Params: { id: string }; Querystring: { before?: string; limit?: string } }>) => {
    const s = session(req.params.id);
    const limit = Math.min(2000, Math.max(1, Number(req.query.limit) || 300));
    return s.itemsPage(req.query.before, limit);
  });
  app.patch("/api/sessions/:id", async (req: FastifyRequest<{ Params: { id: string }; Body: { title?: unknown; archived?: unknown; model?: unknown } }>) => {
    const s = session(req.params.id);
    const body = req.body ?? {};
    if (body.archived !== undefined && typeof body.archived !== "boolean") throw new HttpError(400, "archived must be true or false");
    let title: string | undefined;
    if (body.title !== undefined) {
      title = typeof body.title === "string" ? body.title.replace(/\s+/g, " ").trim() : "";
      if (!title || title.length > 120) throw new HttpError(400, "title must be 1 to 120 characters");
    }
    const model = body.model === undefined ? undefined : ModelChoiceSchema.safeParse(body.model);
    if (model && !model.success) throw new HttpError(400, "model must be {provider, id, effort?}");
    if (model?.success) {
      if (!d.settings.providers[model.data.provider]) throw new HttpError(400, `unknown provider "${model.data.provider}"`);
      if (s.summary.runId) throw new HttpError(400, "a goal's steps run on the persona's model or their own");
    }
    if (title === undefined && body.archived === undefined && !model) throw new HttpError(400, "nothing to change: send title, archived or model");
    if (title !== undefined) s.rename(title);
    if (typeof body.archived === "boolean") s.setArchived(body.archived);
    if (model?.success) s.setModel(model.data);
    return s.summary;
  });
  app.post("/api/sessions/:id/restore", async (req: P) => {
    try {
      return (await d.sessions.restore(req.params.id)).summary;
    } catch (e) {
      throw new HttpError(404, errMsg(e));
    }
  });
  app.post("/api/sessions/:id/fork", async (req: FastifyRequest<{ Params: { id: string }; Body: { before?: unknown } | undefined }>) => {
    const before = req.body?.before;
    if (before !== undefined && typeof before !== "string") throw new HttpError(400, "before must be a message id");
    const src = session(req.params.id);
    const msg = before ? src.items.find((it) => it.id === before) : undefined;
    const s = await d.sessions.fork(src.id, before);
    return { ...s.summary, ...(msg?.kind === "user" ? { draft: { text: msg.text, mentions: msg.mentions ?? [] } } : {}) };
  });
  // ----- file history: Keep / Undo, rewind -----
  const scopeOf = (v: unknown): ChangesScope => (v === "turn" ? "turn" : "conversation");
  const folders = (s: { personaId: string }) => d.personas.get(s.personaId)?.folders ?? [];
  const hostOf = (s: { personaId: string }, p: unknown) => {
    if (typeof p !== "string" || !p) throw new HttpError(400, "path is required");
    const host = toHost(p, folders(s));
    if (!host) throw new HttpError(400, `${p} isn't in one of the persona's writable folders`);
    return host;
  };
  app.get("/api/sessions/:id/changes", async (req: FastifyRequest<{ Params: { id: string }; Querystring: { scope?: string } }>) => {
    const s = session(req.params.id);
    return d.snapshots.changes(s.id, scopeOf(req.query.scope), folders(s));
  });
  app.post("/api/sessions/:id/changes/keep", async (req: FastifyRequest<{ Params: { id: string }; Body: { path?: unknown; paths?: unknown; hunk?: unknown; scope?: unknown } }>) => {
    const s = session(req.params.id);
    const b = req.body ?? {};
    const list = Array.isArray(b.paths) ? b.paths : [b.path];
    for (const p of list) await d.snapshots.keep(s.id, String(p), hostOf(s, p), typeof b.hunk === "number" ? b.hunk : undefined, scopeOf(b.scope));
    hub.broadcast({ type: "changes.updated", sessionId: s.id });
    return { ok: true };
  });
  app.post("/api/sessions/:id/changes/undo", async (req: FastifyRequest<{ Params: { id: string }; Body: { files?: unknown; hunk?: unknown; scope?: unknown } }>) => {
    const s = session(req.params.id);
    const b = req.body ?? {};
    const files = Array.isArray(b.files) ? (b.files as { path?: unknown; hash?: unknown }[]) : [];
    if (!files.length) throw new HttpError(400, "files is required: [{path, hash}]");
    const out: UndoResult = { undone: [], refused: [] };
    for (const f of files) {
      const shown = String(f.path ?? "");
      try {
        await d.snapshots.undo(s.id, hostOf(s, shown), shown, String(f.hash ?? ""), scopeOf(b.scope), typeof b.hunk === "number" && files.length === 1 ? b.hunk : undefined);
        out.undone.push(shown);
      } catch (e) {
        out.refused.push({ path: shown, reason: errMsg(e) });
      }
    }
    hub.broadcast({ type: "changes.updated", sessionId: s.id });
    if (!out.undone.length && files.length === 1) throw new HttpError(409, out.refused[0]!.reason);
    return out;
  });
  app.get("/api/sessions/:id/rewind/:itemId", async (req: P<{ id: string; itemId: string }>) => {
    try {
      return await session(req.params.id).rewindInfo(req.params.itemId);
    } catch (e) {
      throw new HttpError(404, errMsg(e));
    }
  });
  app.post("/api/sessions/:id/rewind", async (req: FastifyRequest<{ Params: { id: string }; Body: { itemId?: unknown; mode?: unknown; overwriteEdits?: unknown } }>) => {
    const s = session(req.params.id);
    const { itemId, mode, overwriteEdits } = req.body ?? {};
    if (typeof itemId !== "string") throw new HttpError(400, "itemId is required");
    if (mode !== "both" && mode !== "conversation" && mode !== "files") throw new HttpError(400, "mode must be both, conversation or files");
    try {
      return await s.rewind(itemId, mode, overwriteEdits === true);
    } catch (e) {
      throw new HttpError(409, errMsg(e));
    }
  });
  app.get("/api/personas/:id/mentions", async (req: FastifyRequest<{ Params: { id: string }; Querystring: { q?: string; session?: string } }>) => {
    const p = persona(req.params.id);
    const convs = d.sessions.list(p.id).filter((c) => c.id !== req.query.session && !c.trigger && (c.messages ?? 1) > 0);
    return d.mentions.candidates(p.id, p.folders, String(req.query.q ?? ""), convs);
  });
  app.post("/api/personas/:id/permissions/shadowed", async (req: FastifyRequest<{ Params: { id: string }; Body: { rules?: unknown } }>) => {
    const p = persona(req.params.id);
    if (!p.config) return [];
    const rules = Array.isArray(req.body?.rules) ? req.body.rules.map(String) : [];
    return shadowedRules(p.config.permissions, rules);
  });
  app.get("/api/sessions/:id/diffs", async (req: P) => d.diffs.list(session(req.params.id).id));
  app.get("/api/sessions/:id/diffs/:diffId", async (req: P<{ id: string; diffId: string }>, reply) => {
    const view = await d.diffs.get(session(req.params.id).id, req.params.diffId);
    if (!view) return reply.code(404).send({ error: "That diff is gone." });
    return view;
  });
  app.get("/api/sessions/:id/tools", async (req: P) => session(req.params.id).tools());
  app.post("/api/sessions/:id/attachments", async (req: FastifyRequest<{ Params: { id: string }; Body: { name: string; mediaType: string; data: string } }>) => {
    session(req.params.id);
    return d.attachments.save(req.params.id, req.body ?? ({} as never));
  });
  app.get("/api/personas/:id/attachments", async (req: P) => {
    persona(req.params.id);
    const out: (AttachmentMeta & { sessionId: string; itemId: string; ts: string })[] = [];
    for (const sum of d.sessions.list(req.params.id)) {
      for (const it of d.sessions.get(sum.id)?.items ?? []) {
        if (it.kind === "user" && it.attachments) for (const a of it.attachments) out.push({ ...a, sessionId: sum.id, itemId: it.id, ts: it.ts });
      }
    }
    return out.sort((a, b) => b.ts.localeCompare(a.ts));
  });
  app.get("/api/sessions/:id/attachments/:attId/file", async (req: P<{ id: string; attId: string }>, reply) => {
    session(req.params.id);
    const { meta, data } = await d.attachments.get(req.params.id, req.params.attId);
    // Only images and PDFs render inline; anything else (HTML, SVG, scripts) downloads, so an
    // uploaded file can never run inside Swan's own origin.
    const inline = meta.kind === "image" || meta.kind === "pdf";
    return reply
      .header("content-type", inline ? meta.mediaType : "application/octet-stream")
      .header("content-disposition", `${inline ? "inline" : "attachment"}; filename="${meta.name.replace(/"/g, "")}"`)
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox")
      .header("cache-control", "private, max-age=3600")
      .send(data);
  });
  app.post("/api/sessions/:id/messages", async (req: FastifyRequest<{ Params: { id: string }; Body: { text: string; attachments?: string[]; mode?: string; mentions?: unknown; pastes?: unknown } }>) => {
    const mode = req.body?.mode ?? "steer";
    if (mode !== "steer" && mode !== "next") throw new HttpError(400, "mode must be steer or next");
    await session(req.params.id).sendMessage(String(req.body?.text ?? ""), Array.isArray(req.body?.attachments) ? req.body.attachments.map(String) : [], mode, mentionsOf(req.body?.mentions), pastesOf(req.body?.pastes));
    return { ok: true };
  });
  app.patch("/api/sessions/:id/queue/:qid", async (req: FastifyRequest<{ Params: { id: string; qid: string }; Body: { text?: unknown } }>) => {
    const s = session(req.params.id);
    if (typeof req.body?.text !== "string") throw new HttpError(400, "text must be a string");
    if (!s.editQueued(req.params.qid, req.body.text)) throw new HttpError(409, "The agent has read that message already.");
    return s.summary;
  });
  app.delete("/api/sessions/:id/queue/:qid", async (req: P<{ id: string; qid: string }>) => {
    const s = session(req.params.id);
    if (!s.removeQueued(req.params.qid)) throw new HttpError(409, "The agent has read that message already.");
    return s.summary;
  });
  app.post("/api/sessions/:id/interrupt", async (req: P) => {
    session(req.params.id).interrupt();
    return { ok: true };
  });
  app.post("/api/sessions/:id/approvals/:toolUseId", async (req: FastifyRequest<{ Params: { id: string; toolUseId: string }; Body: ApprovalBody }>) => {
    const body = req.body;
    if (!body || !["allow", "allow_session", "allow_always", "deny"].includes(body.decision)) throw new HttpError(400, "decision must be allow, allow_session, allow_always or deny");
    const answer = AnswerSchema.safeParse(body.answer ?? {});
    if (!answer.success) throw new HttpError(400, `answer.${answer.error.issues[0]?.path.join(".")}: ${answer.error.issues[0]?.message}`);
    session(req.params.id).approve(req.params.toolUseId, { ...body, ...(body.answer ? { answer: answer.data } : {}) });
    return { ok: true };
  });
  app.post("/api/sessions/:id/agents/:agentId/stop", async (req: P<{ id: string; agentId: string }>) => {
    session(req.params.id).stopAgents(req.params.agentId === "all" ? undefined : req.params.agentId);
    return { ok: true };
  });
  app.post("/api/sessions/:id/stop", async (req: P) => {
    const s = session(req.params.id);
    await s.stop();
    return s.summary;
  });
  app.delete("/api/sessions/:id", async (req: P) => {
    session(req.params.id);
    await d.sessions.remove(req.params.id);
    return { ok: true };
  });

  // ----- Swan: the conversation to open for a persona -----
  app.get("/api/personas/:id/conversation", async (req: P) => {
    const p = persona(req.params.id);
    if (!p.config) throw new HttpError(400, `persona "${p.id}" is invalid: ${p.errors.join("; ")}`);
    return opened(d.sessions.conversation(p.id));
  });
  app.get("/api/personas/:id/commands", async (req: P) => {
    persona(req.params.id);
    return d.sessions.conversation(req.params.id).commands();
  });
  app.get("/api/personas/:id/config", async (req: P) => {
    persona(req.params.id);
    return d.personas.configView(req.params.id);
  });
  app.put("/api/personas/:id/config", async (req: FastifyRequest<{ Params: { id: string }; Body: PersonaConfigView }>) => {
    persona(req.params.id);
    return d.personas.saveConfig(req.params.id, req.body);
  });
  app.get("/api/models", async () => d.catalog.list());
  app.get("/api/approvals", async () => d.sessions.pendingApprovals());
  app.delete("/api/sessions/:id/allowances", async (req: P) => {
    const s = session(req.params.id);
    s.resetAllowances();
    return s.summary;
  });
  app.delete("/api/sessions/:id/allowances/:rule", async (req: P<{ id: string; rule: string }>) => {
    const s = session(req.params.id);
    s.removeAllowance(decodeURIComponent(req.params.rule));
    return s.summary;
  });

  // ----- memory (persona-private) -----
  app.get("/api/personas/:id/memory", async (req: FastifyRequest<{ Params: { id: string }; Querystring: { query?: string; type?: string; status?: string } }>) => {
    persona(req.params.id);
    return d.memory.list(req.params.id, req.query);
  });
  app.post("/api/personas/:id/memory", async (req: FastifyRequest<{ Params: { id: string }; Body: { content: string; type: MemoryType; pinned?: boolean } }>) => {
    persona(req.params.id);
    return d.memory.add(req.params.id, { content: req.body?.content ?? "", type: req.body?.type, origin: "user", sources: ["user"], pinned: req.body?.pinned, by: "user" });
  });
  app.put("/api/personas/:id/memory/:recordId", async (req: FastifyRequest<{ Params: { id: string; recordId: string }; Body: { content?: string; type?: MemoryType } }>) => {
    persona(req.params.id);
    return d.memory.edit(req.params.id, req.params.recordId, req.body ?? {});
  });
  app.post("/api/personas/:id/memory/:recordId/:action", async (req: P<{ id: string; recordId: string; action: string }>) => {
    persona(req.params.id);
    const a = req.params.action;
    if (a !== "pin" && a !== "unpin" && a !== "archive" && a !== "forget") throw new HttpError(400, "action must be pin, unpin, archive or forget");
    return d.memory.act(req.params.id, req.params.recordId, a);
  });
  app.get("/api/personas/:id/memory-history", async (req: P) => {
    persona(req.params.id);
    return d.memory.history(req.params.id);
  });
  app.get("/api/personas/:id/checkpoint", async (req: FastifyRequest<{ Params: { id: string }; Querystring: { sessionId?: string } }>) => {
    persona(req.params.id);
    const sid = req.query.sessionId;
    if (!sid) return d.memory.latestCheckpoint(req.params.id);
    const own = new Set((d.sessions.get(sid)?.items ?? []).map((it) => it.id));
    return d.memory.latestCheckpoint(req.params.id, sid, (id) => own.has(id));
  });

  // ----- usage -----
  app.get("/api/usage", async (req: FastifyRequest<{ Querystring: { personaId?: string; period?: string } }>) => {
    const p = persona(req.query.personaId ?? "");
    return d.usage.report(p.id, req.query.period === "all" ? "all" : "today");
  });
  app.get("/api/providers/:name/allowance", async (req: P<{ name: string }>) => d.catalog.allowance(req.params.name));

  app.get("/api/egress", async (req: FastifyRequest<{ Querystring: { sessionId?: string; limit?: string } }>) =>
    d.proxy.events(req.query.sessionId || undefined, Math.min(2000, Number(req.query.limit ?? 200) || 200)),
  );

  // ----- live events -----
  app.get("/api/ws", { websocket: true }, (ws, req) => {
    const watcher = new URLSearchParams(req.url.split("?")[1] ?? "").get("presence") === "none";
    const client = hub.add(ws, !watcher);
    ws.send(JSON.stringify({ type: "hello", runtime: d.runtime.status, version: d.version } satisfies ServerEvent));
    ws.on("message", (raw) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object" || typeof msg.sessionId !== "string") return;
      if (msg.type === "subscribe") {
        const s = d.sessions.get(msg.sessionId);
        if (!s) return;
        client.subs.add(msg.sessionId);
        ws.send(JSON.stringify(subscribed(s, msg.have)));
      } else if (msg.type === "unsubscribe") client.subs.delete(msg.sessionId);
    });
  });

  // The UI ships inside the desktop app; this server only answers the API.
  app.get("/", async (_req, reply) => reply.type("text/plain").send("This is Swan's server. Open the Swan app to use it.\n"));
  app.setNotFoundHandler(async (_req, reply) => reply.code(404).send({ error: "not found" }));

  await app.listen({ host: "127.0.0.1", port: d.settings.port });
  const port = (app.server.address() as AddressInfo).port;
  log.info("api", `API on http://127.0.0.1:${port}`);
  return { app, port };
}

