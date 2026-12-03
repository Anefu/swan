// Where playbooks live and which version may run. Two places (decision 1): the persona's folder,
// PH_HOME/personas/<id>/playbooks/<name>.ts, changed only through Swan's UI and API; and project
// repos, <folder>/.swan/playbooks/<name>.ts in any of the persona's folders, versioned with the code.
//
// A playbook can pre-approve commands, so it is policy: Swan records the hash of every version the
// user saved or approved (playbooks/approved.json), and runs only that version. A file that changed
// outside Swan, or a new version in a repo, waits for the user's approval with a diff.

import { promises as fs } from "node:fs";
import path from "node:path";
import type { PlaybookInput, PlaybookSource, PlaybookSummary, PlaybookTrust } from "@ph/shared";
import type { PersonaStore } from "../personas.js";
import { paths } from "../settings.js";
import { errMsg, exists, TypedEmitter, writeFileAtomic } from "../util.js";
import { GONE, GONE_CALL } from "./gone.js";
import { hashSource, isWatcherTrigger, parsePlaybook, PLAYBOOK_NAME, PlaybookError, type OnTrigger, type Playbook } from "./source.js";
import { playbookDirs, RunStore } from "./store.js";

interface Approved {
  hash: string;
  path: string;
  at: string;
  version: number; // counts up with each approved version
}

export class PlaybookNotRunnable extends Error {
  constructor(
    message: string,
    readonly trust: PlaybookTrust,
  ) {
    super(message);
  }
}

export const personaPlaybookDir = (personaId: string) => path.join(paths.personas, personaId, "playbooks");
const keyOf = (personaId: string, name: string) => `${personaId}/${name}`;

interface Found {
  personaId: string;
  name: string;
  file: string;
  source: "persona" | "repo";
}

/** Emits "changed" (personaId) when a playbook is saved, approved or removed through Swan. */
export class PlaybookLibrary extends TypedEmitter<{ changed: [string] }> {
  private approved: Record<string, Approved> | null = null;
  private cache = new Map<string, { mtimeMs: number; size: number; text: string; parsed: Playbook | null; error: string | null }>();

  constructor(
    private personas: Pick<PersonaStore, "get" | "list">,
    readonly store = new RunStore(),
  ) {
    super();
  }

  private file() {
    return path.join(playbookDirs.root(), "approved.json");
  }

  private async loadApproved(): Promise<Record<string, Approved>> {
    if (this.approved) return this.approved;
    try {
      this.approved = JSON.parse(await fs.readFile(this.file(), "utf8")) as Record<string, Approved>;
    } catch {
      this.approved = {};
    }
    return this.approved;
  }

  private async saveApproved() {
    await fs.mkdir(playbookDirs.root(), { recursive: true, mode: 0o700 });
    await writeFileAtomic(this.file(), JSON.stringify(this.approved, null, 1), 0o600);
  }

  /** Every playbook file of a persona: its own folder first, then repos (a repo can't shadow the persona's). */
  private async find(personaId: string): Promise<Found[]> {
    const out: Found[] = [];
    const seen = new Set<string>();
    const scan = async (dir: string, source: Found["source"]) => {
      let names: string[] = [];
      try {
        names = (await fs.readdir(dir)).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.endsWith(".d.ts"));
      } catch {
        return;
      }
      for (const f of names.sort()) {
        const name = f.slice(0, -3);
        if (!PLAYBOOK_NAME.test(name) || seen.has(name)) continue;
        seen.add(name);
        out.push({ personaId, name, file: path.join(dir, f), source });
      }
    };
    await scan(personaPlaybookDir(personaId), "persona");
    for (const f of this.personas.get(personaId)?.folders ?? []) await scan(path.join(f.hostPath, ".swan", "playbooks"), "repo");
    return out;
  }

  private async read(file: string) {
    const st = await fs.stat(file);
    const c = this.cache.get(file);
    if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c;
    const text = await fs.readFile(file, "utf8");
    let parsed: Playbook | null = null;
    let error: string | null = null;
    try {
      parsed = await parsePlaybook(text);
    } catch (e) {
      error = e instanceof PlaybookError ? e.message : errMsg(e);
    }
    const entry = { mtimeMs: st.mtimeMs, size: st.size, text, parsed, error };
    this.cache.set(file, entry);
    return entry;
  }

  private summarize(f: Found, r: Awaited<ReturnType<PlaybookLibrary["read"]>>, a: Approved | undefined): PlaybookSummary {
    const hash = hashSource(r.text);
    const trust: PlaybookTrust = a?.hash === hash && a.path === f.file ? "approved" : a ? "changed" : f.source === "repo" ? "new" : "changed";
    const pb = r.parsed;
    const inputs: PlaybookInput[] = pb ? Object.entries(pb.inputs).map(([name, fl]) => ({ name, type: fl.text.replace(/\s*=.*$/, "").replace(/\?$/, ""), ...(fl.hasDefault ? { default: fl.default } : {}), optional: fl.optional || fl.hasDefault })) : [];
    const errors = r.error ? [r.error] : pb && pb.meta.name !== f.name ? [`meta.name is "${pb.meta.name}" but the file is ${f.name}.ts`] : pb && GONE_CALL.test(pb.body) ? [GONE] : [];
    return {
      personaId: f.personaId,
      name: f.name,
      description: pb?.meta.description ?? "",
      source: f.source,
      path: f.file,
      hash,
      trust,
      ...(a && a.hash !== hash ? { approvedHash: a.hash } : {}),
      inputs,
      on: (pb?.meta.on ?? []).map((t) => `${isWatcherTrigger(t) ? "watcher" : "schedule"} ${t.name}`),
      errors,
      ...(pb?.meta.goal ? { goal: { from: pb.meta.goal.from } } : {}),
      whenAway: pb?.meta.whenAway ?? "deny",
    };
  }

  async list(personaId?: string): Promise<PlaybookSummary[]> {
    const approved = await this.loadApproved();
    const ids = personaId ? [personaId] : this.personas.list().map((p) => p.id);
    const out: PlaybookSummary[] = [];
    for (const id of ids) {
      for (const f of await this.find(id)) {
        try {
          out.push(this.summarize(f, await this.read(f.file), approved[keyOf(id, f.name)]));
        } catch {
          // removed while listing
        }
      }
    }
    return out;
  }

  private async found(personaId: string, name: string): Promise<Found> {
    const f = (await this.find(personaId)).find((x) => x.name === name);
    if (!f) throw new Error(`no playbook "${name}" in this persona`);
    return f;
  }

  async source(personaId: string, name: string): Promise<PlaybookSource> {
    const f = await this.found(personaId, name);
    const r = await this.read(f.file);
    const a = (await this.loadApproved())[keyOf(personaId, name)];
    const summary = this.summarize(f, r, a);
    let approvedText: string | undefined;
    if (a && a.hash !== summary.hash) approvedText = await this.store.loadVersion(a.hash).catch(() => undefined);
    return { summary, source: r.text, ...(approvedText !== undefined ? { approved: approvedText } : {}) };
  }

  /** The version that may run now. Throws PlaybookNotRunnable when the file isn't approved as it is. */
  async runnable(personaId: string, name: string): Promise<{ pb: Playbook; summary: PlaybookSummary; version: number }> {
    const f = await this.found(personaId, name);
    const r = await this.read(f.file);
    const a = (await this.loadApproved())[keyOf(personaId, name)];
    const summary = this.summarize(f, r, a);
    if (summary.errors.length) throw new PlaybookNotRunnable(`${name} can't run: ${summary.errors[0]}`, summary.trust);
    if (summary.trust === "changed") throw new PlaybookNotRunnable(`${name} changed outside Swan. Review the change in the persona's Playbooks settings and approve it before it runs.`, "changed");
    if (summary.trust === "new") throw new PlaybookNotRunnable(`${name} is a new version from ${path.dirname(path.dirname(path.dirname(f.file)))}. Review it in the persona's Playbooks settings and approve it before it runs.`, "new");
    return { pb: r.parsed!, summary, version: a!.version };
  }

  private versions = new Map<string, Playbook>();

  /** A version a run is pinned to, checked against its hash (the file could have been changed on disk). */
  async version(hash: string): Promise<Playbook> {
    const text = await this.store.loadVersion(hash);
    if (hashSource(text) !== hash) throw new Error("the saved playbook version doesn't match its hash: it was changed outside Swan");
    let pb = this.versions.get(hash);
    if (!pb) this.versions.set(hash, (pb = await parsePlaybook(text)));
    return pb;
  }

  /**
   * What starts a persona's playbooks on its own (meta.on), from their approved versions only: a
   * change outside Swan can't add a trigger before the user approves it.
   */
  async approvedTriggers(personaId: string): Promise<{ playbook: string; on: OnTrigger }[]> {
    const approved = await this.loadApproved();
    const out: { playbook: string; on: OnTrigger }[] = [];
    for (const f of await this.find(personaId)) {
      const a = approved[keyOf(personaId, f.name)];
      if (!a || a.path !== f.file) continue;
      const pb = await this.version(a.hash).catch(() => null);
      for (const on of pb?.meta.on ?? []) out.push({ playbook: f.name, on });
    }
    return out;
  }

  /** The approved version of a playbook now, for a running run to pick up at its next checkpoint. */
  async latestApproved(personaId: string, name: string): Promise<Playbook | null> {
    const a = (await this.loadApproved())[keyOf(personaId, name)];
    return a ? this.version(a.hash).catch(() => null) : null;
  }

  private async approve(personaId: string, name: string, file: string, text: string) {
    const approved = await this.loadApproved();
    const k = keyOf(personaId, name);
    const hash = hashSource(text);
    if (approved[k]?.hash === hash && approved[k]?.path === file) return;
    await this.store.saveVersion(hash, text);
    approved[k] = { hash, path: file, at: new Date().toISOString(), version: (approved[k]?.version ?? 0) + 1 };
    await this.saveApproved();
  }

  /** Save into the persona's folder: written through Swan's UI or API, so this version is approved. */
  async save(personaId: string, name: string, text: string): Promise<PlaybookSummary> {
    if (!this.personas.get(personaId)) throw new Error(`persona "${personaId}" not found`);
    if (!PLAYBOOK_NAME.test(name)) throw new Error("A playbook's name is lowercase letters, digits and dashes.");
    const pb = await parsePlaybook(text);
    if (pb.meta.name !== name) throw new Error(`meta.name is "${pb.meta.name}"; save it as ${pb.meta.name}, or change meta.name to "${name}".`);
    const existing = (await this.find(personaId)).find((f) => f.name === name);
    if (existing?.source === "repo") throw new Error(`${name} lives in a project repo (${existing.file}); change it there, then approve the new version here.`);
    const dir = personaPlaybookDir(personaId);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${name}.ts`);
    await writeFileAtomic(file, text, 0o600);
    await this.approve(personaId, name, file, text);
    this.emit("changed", personaId);
    return (await this.list(personaId)).find((p) => p.name === name)!;
  }

  /** Approve the file as it is now; `hash` must be the version the user reviewed. */
  async approveFile(personaId: string, name: string, hash: string): Promise<PlaybookSummary> {
    const f = await this.found(personaId, name);
    const text = await fs.readFile(f.file, "utf8");
    if (hashSource(text) !== hash) throw new Error("The file changed again since you reviewed it: look at it once more.");
    await parsePlaybook(text);
    await this.approve(personaId, name, f.file, text);
    this.emit("changed", personaId);
    return (await this.list(personaId)).find((p) => p.name === name)!;
  }

  async remove(personaId: string, name: string) {
    const f = await this.found(personaId, name);
    if (f.source === "repo") throw new Error(`${name} lives in a project repo (${f.file}); remove it there.`);
    await fs.rm(f.file, { force: true });
    const approved = await this.loadApproved();
    delete approved[keyOf(personaId, name)];
    await this.saveApproved();
    this.emit("changed", personaId);
  }

  /** The persona was deleted: its own playbooks and their approvals go too (a repo's stay in the repo). */
  async removePersona(personaId: string) {
    await fs.rm(path.dirname(personaPlaybookDir(personaId)), { recursive: true, force: true });
    const approved = await this.loadApproved();
    for (const k of Object.keys(approved)) if (k.startsWith(`${personaId}/`)) delete approved[k];
    await this.saveApproved();
    this.emit("changed", personaId);
  }

  /** Only for tests and first-run seeding: the version on disk is approved as it is. */
  async trustOnDisk(personaId: string, name: string) {
    const f = await this.found(personaId, name);
    if (await exists(f.file)) await this.approve(personaId, name, f.file, await fs.readFile(f.file, "utf8"));
  }
}
