import { createHash } from "node:crypto";
import { constants as fsc, promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ChangesScope, FolderMount, TrackedChanges, TrackedFile, UndoResult } from "@ph/shared";
import { diffLines, joinLines, revertHunk, textLines, type LineHunk } from "./linediff.js";
import { paths } from "./settings.js";
import { errMsg, exists, log, nowIso, randomId, writeFileAtomic } from "./util.js";

/** Folders a walk never enters: rebuilt or managed by tools, and often huge. */
const IGNORED_DIRS = new Set([".git", "node_modules", ".hg", ".svn", ".venv", "venv", "__pycache__", ".mypy_cache", ".pytest_cache", ".tox", ".next", ".nuxt", ".turbo", ".cache", ".gradle", ".idea", "target", "dist", "build", ".terraform", ".DS_Store"]);
/** Not entered either: rebuilt folders, and goals' checkouts (<repo>/.swan/goals), which are other work going on at the same time. */
export const skipped = (dir: string, name: string) => IGNORED_DIRS.has(name) || (name === "goals" && path.basename(dir) === ".swan");
const WATCH_FILES = 10_000; // files a command watch looks at per folder set; past this it is partial
const COPY_MAX = 50 * 1024 * 1024; // a file tool's write keeps a copy of files up to this size
const DIFF_MAX = 2 * 1024 * 1024; // larger files show as binary: only Undo file
const COPY_SMALL = 5 * 1024 * 1024; // without copy-on-write, a command watch copies files up to this size…
const COPY_BUDGET = 200 * 1024 * 1024; // …and this much in all, per message

const RecordSchema = z.object({
  path: z.string(), // on this machine
  before: z.enum(["absent", "saved", "lost"]),
  blob: z.string().optional(),
  mode: z.number().optional(),
  by: z.enum(["tool", "command"]),
});
const CheckpointSchema = z.object({
  id: z.string(), // the user message (chat item id)
  ts: z.string(),
  files: z.array(RecordSchema),
  commands: z.number(),
  partial: z.boolean().optional(),
});
const StoreSchema = z.object({
  checkpoints: z.array(CheckpointSchema),
  kept: z.record(z.string(), z.object({ file: z.string().optional(), hunks: z.array(z.string()) })),
  // Each file's hash as the agent left it when its last turn ended: anything else means someone else
  // changed it since, and a rewind must not overwrite that without asking.
  left: z.record(z.string(), z.string()).default({}),
});
type FileRecord = z.infer<typeof RecordSchema>;
export type Checkpoint = z.infer<typeof CheckpointSchema>;
type Store = z.infer<typeof StoreSchema>;

type Stat = { size: number; mtimeMs: number; ino: number };
/** What a command watch saw before the first command after a message: files, and clones of them. */
interface Watch {
  checkpoint: string;
  roots: string[];
  before: Map<string, Stat>;
  staging: string;
  cloned: Set<string>;
  partial: boolean;
}

export class ChangedSinceError extends Error {}

export const hashOf = (data: Buffer | null) => (data === null ? "absent" : createHash("sha256").update(data).digest("hex").slice(0, 32));
const hunkKey = (h: { lines: { kind: string; text: string }[] }) =>
  createHash("sha1")
    .update(h.lines.filter((l) => l.kind !== "ctx").map((l) => `${l.kind === "add" ? "+" : "-"}${l.text}`).join("\n"))
    .digest("hex")
    .slice(0, 20);
const isBinary = (b: Buffer) => b.length > DIFF_MAX || b.subarray(0, 8000).includes(0);

async function readOrNull(file: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw e;
  }
}

/** Files under `roots`, skipping IGNORED_DIRS and symbolic links, up to `limit`. */
export async function walkFiles(roots: string[], limit: number): Promise<{ files: Map<string, Stat>; partial: boolean }> {
  const files = new Map<string, Stat>();
  let partial = false;
  const stack = [...roots];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (skipped(dir, e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        if (files.size >= limit) {
          partial = true;
          continue;
        }
        try {
          const st = await fs.lstat(full);
          files.set(full, { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
        } catch {
          /* gone meanwhile */
        }
      }
    }
  }
  return { files, partial };
}

/** The sandbox path for a path on this machine, through the folder that holds it. */
export function toSandbox(hostPath: string, folders: FolderMount[]): string {
  for (const f of folders) if (hostPath === f.hostPath || hostPath.startsWith(f.hostPath + path.sep)) return path.posix.join(f.mountPath, path.relative(f.hostPath, hostPath).split(path.sep).join("/"));
  return hostPath;
}

/** The path on this machine for a sandbox path in one of the writable folders, or null. */
export function toHost(sandboxPath: string, folders: FolderMount[], writableOnly = true): string | null {
  const p = path.posix.normalize(sandboxPath);
  for (const f of folders) {
    if (writableOnly && f.mode !== "rw") continue;
    if (p === f.mountPath || p.startsWith(f.mountPath.replace(/\/$/, "") + "/")) {
      const rel = path.posix.relative(f.mountPath, p);
      if (rel.startsWith("..")) continue;
      return path.join(f.hostPath, ...rel.split("/"));
    }
  }
  return null;
}

/**
 * File history, one per conversation: before the agent's first change to a file after a user
 * message (a checkpoint), a copy of that file as it was. Kept under PH_HOME/snapshots/<conversation>,
 * dropped with the conversation when it is purged.
 *
 * File tools say which file they change, so their copies are exact. A command could change anything:
 * before the first command after a message, the writable folders are walked and their files cloned
 * (copy-on-write where the disk can, so it costs no space); after each command, the files it changed
 * keep their clone and the rest are let go when the turn ends. Without clones a command's changes
 * are known but can't be undone ("lost").
 */
export class SnapshotStore {
  private cache = new Map<string, Promise<Store>>();
  private chains = new Map<string, Promise<unknown>>();
  private watches = new Map<string, Watch>();

  constructor(private root = () => path.join(paths.home, "snapshots")) {}

  private dir(sessionId: string) {
    if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error(`bad conversation id ${JSON.stringify(sessionId)}`);
    return path.join(this.root(), sessionId);
  }
  private index(sessionId: string) {
    return path.join(this.dir(sessionId), "index.json");
  }
  private blob(sessionId: string, id: string) {
    return path.join(this.dir(sessionId), "blobs", id);
  }

  private load(sessionId: string): Promise<Store> {
    let s = this.cache.get(sessionId);
    if (!s) {
      s = fs.readFile(this.index(sessionId), "utf8").then(
        (raw) => {
          try {
            return StoreSchema.parse(JSON.parse(raw));
          } catch {
            return { checkpoints: [], kept: {}, left: {} };
          }
        },
        () => ({ checkpoints: [], kept: {}, left: {} }),
      );
      this.cache.set(sessionId, s);
    }
    return s;
  }

  /** One change at a time per conversation, saved after. */
  private change<T>(sessionId: string, fn: (s: Store) => Promise<T> | T): Promise<T> {
    const run = (this.chains.get(sessionId) ?? Promise.resolve()).then(async () => {
      const s = await this.load(sessionId);
      const out = await fn(s);
      await fs.mkdir(path.join(this.dir(sessionId), "blobs"), { recursive: true, mode: 0o700 });
      await writeFileAtomic(this.index(sessionId), JSON.stringify(s), 0o600);
      return out;
    });
    this.chains.set(sessionId, run.catch(() => {}));
    return run;
  }

  private async read(sessionId: string): Promise<Store> {
    await this.chains.get(sessionId);
    return this.load(sessionId);
  }

  private static checkpoint(s: Store, id: string): Checkpoint {
    let cp = s.checkpoints.find((c) => c.id === id);
    if (!cp) {
      cp = { id, ts: nowIso(), files: [], commands: 0 };
      s.checkpoints.push(cp);
    }
    return cp;
  }

  /** Before a file tool writes `hostPath`: a copy of it as it is, unless this checkpoint has one. */
  beforeWrite(sessionId: string, checkpointId: string, hostPath: string): Promise<void> {
    return this.change(sessionId, async (s) => {
      const cp = SnapshotStore.checkpoint(s, checkpointId);
      if (cp.files.some((f) => f.path === hostPath)) return;
      cp.files.push(await this.capture(sessionId, hostPath, "tool"));
    });
  }

  private async capture(sessionId: string, hostPath: string, by: FileRecord["by"]): Promise<FileRecord> {
    let st: import("node:fs").Stats;
    try {
      st = await fs.lstat(hostPath);
    } catch {
      return { path: hostPath, before: "absent", by };
    }
    if (!st.isFile() || st.size > COPY_MAX) return { path: hostPath, before: "lost", by };
    const id = randomId("b", 10);
    await fs.mkdir(path.dirname(this.blob(sessionId, id)), { recursive: true, mode: 0o700 });
    await fs.copyFile(hostPath, this.blob(sessionId, id), fsc.COPYFILE_FICLONE);
    return { path: hostPath, before: "saved", blob: id, mode: st.mode & 0o7777, by };
  }

  /** A command is about to run: on the first one after the message, note the folders' files and clone them. */
  beforeCommand(sessionId: string, checkpointId: string, roots: string[]): Promise<void> {
    return this.change(sessionId, async (s) => {
      SnapshotStore.checkpoint(s, checkpointId).commands++;
      const had = this.watches.get(sessionId);
      if (had?.checkpoint === checkpointId || !roots.length) return;
      if (had) await this.endWatch(sessionId);
      const { files, partial } = await walkFiles(roots, WATCH_FILES);
      const staging = path.join(this.dir(sessionId), "staging");
      await fs.rm(staging, { recursive: true, force: true });
      const watch: Watch = { checkpoint: checkpointId, roots, before: files, staging, cloned: new Set(), partial };
      // Copy-on-write clones cost no space (APFS, Btrfs, XFS). Node can't force a clone on macOS
      // (ENOSYS), where the plain flag clones on APFS and copies elsewhere; where clones fail for
      // sure, plain copies of small files only, within a budget.
      let force: boolean | "budget" = true;
      let budget = COPY_BUDGET;
      for (const [file, st] of files) {
        const dest = path.join(staging, hashOf(Buffer.from(file)));
        try {
          await fs.mkdir(staging, { recursive: true, mode: 0o700 });
          if (force === true) await fs.copyFile(file, dest, fsc.COPYFILE_FICLONE_FORCE);
          else if ((force === false && st.size <= COPY_MAX) || (st.size <= COPY_SMALL && st.size <= budget)) {
            await fs.copyFile(file, dest, fsc.COPYFILE_FICLONE);
            if (force === "budget") budget -= st.size;
          } else continue;
          watch.cloned.add(file);
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code ?? "";
          if (force !== true) continue;
          if (code === "ENOSYS") force = false; // macOS: clone (APFS) or copy, as the disk allows
          else if (["ENOTSUP", "EXDEV", "EOPNOTSUPP", "EINVAL", "EPERM"].includes(code)) force = "budget";
          else continue;
          try {
            if (force === "budget" && (st.size > COPY_SMALL || st.size > budget)) continue;
            await fs.copyFile(file, dest, fsc.COPYFILE_FICLONE);
            if (force === "budget") budget -= st.size;
            watch.cloned.add(file);
          } catch {
            /* gone meanwhile, or unreadable: changes to it stay visible, not undoable */
          }
        }
      }
      if (partial) SnapshotStore.checkpoint(s, checkpointId).partial = true;
      this.watches.set(sessionId, watch);
    });
  }

  /** After a command: what it changed since the watch began joins the checkpoint, with its clone. */
  afterCommand(sessionId: string): Promise<void> {
    return this.change(sessionId, async (s) => {
      const w = this.watches.get(sessionId);
      if (!w) return;
      const cp = SnapshotStore.checkpoint(s, w.checkpoint);
      const now = await walkFiles(w.roots, WATCH_FILES);
      const known = new Set(cp.files.map((f) => f.path));
      const same = (a: Stat, b: Stat) => a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino;
      for (const [file, st] of w.before) {
        if (known.has(file)) continue;
        const after = now.files.get(file);
        if (after && same(st, after)) continue;
        if (!after && now.partial) continue; // not seen: maybe only past the limit
        cp.files.push(await this.adopt(sessionId, w, file));
      }
      for (const file of now.files.keys()) if (!known.has(file) && !w.before.has(file) && !w.partial) cp.files.push({ path: file, before: "absent", by: "command" });
    });
  }

  private async adopt(sessionId: string, w: Watch, file: string): Promise<FileRecord> {
    if (!w.cloned.has(file)) return { path: file, before: "lost", by: "command" };
    const id = randomId("b", 10);
    await fs.rename(path.join(w.staging, hashOf(Buffer.from(file))), this.blob(sessionId, id));
    w.cloned.delete(file);
    return { path: file, before: "saved", blob: id, mode: (await fs.lstat(this.blob(sessionId, id))).mode & 0o7777, by: "command" };
  }

  /** The turn ended: clones of files no command changed go, and the files it changed are noted as it left them. */
  async endTurn(sessionId: string) {
    await this.chains.get(sessionId);
    await this.endWatch(sessionId);
    await this.change(sessionId, async (s) => {
      const cp = s.checkpoints.at(-1);
      for (const f of cp?.files ?? []) s.left[f.path] = hashOf(await readOrNull(f.path).catch(() => null));
    });
  }

  /**
   * Files a rewind to before `checkpointId` would change that were edited after the agent's last
   * turn left them (by the user, an editor or another program). Files with no note (history from
   * before notes were kept) are not reported.
   */
  async editedSince(sessionId: string, checkpointId: string): Promise<string[]> {
    const s = await this.read(sessionId);
    if (!s.checkpoints.some((c) => c.id === checkpointId)) return [];
    const out: string[] = [];
    for (const r of SnapshotStore.bases(s, checkpointId).values()) {
      const left = s.left[r.path];
      if (left === undefined) continue;
      const data = await this.baseData(sessionId, r);
      if (data === undefined) continue; // can't be put back anyway
      const now = await readOrNull(r.path).catch(() => null);
      if (data === null ? now === null : now?.equals(data)) continue; // already as it was
      if (hashOf(now) !== left) out.push(r.path);
    }
    return out;
  }

  private async endWatch(sessionId: string) {
    const w = this.watches.get(sessionId);
    this.watches.delete(sessionId);
    if (w) await fs.rm(w.staging, { recursive: true, force: true }).catch(() => {});
  }

  async checkpoints(sessionId: string): Promise<Checkpoint[]> {
    return (await this.read(sessionId)).checkpoints;
  }

  /** Each file's earliest record in the checkpoints from `from` on (an id, or the start). */
  private static bases(s: Store, from?: string): Map<string, FileRecord> {
    const at = from === undefined ? 0 : s.checkpoints.findIndex((c) => c.id === from);
    const out = new Map<string, FileRecord>();
    if (at < 0) return out;
    for (const cp of s.checkpoints.slice(at)) for (const f of cp.files) if (!out.has(f.path)) out.set(f.path, f);
    return out;
  }

  private async baseData(sessionId: string, r: FileRecord): Promise<Buffer | null | undefined> {
    if (r.before === "absent") return null;
    if (r.before === "lost") return undefined;
    return (await readOrNull(this.blob(sessionId, r.blob!))) ?? undefined;
  }

  /** What changed after a message: files and commands, and how many of the files can't go back. */
  async after(sessionId: string, checkpointId: string, laterIds: string[]): Promise<{ files: number; commands: number; lost: number }> {
    const s = await this.read(sessionId);
    const ids = new Set([checkpointId, ...laterIds]);
    const cps = s.checkpoints.filter((c) => ids.has(c.id));
    const files = new Map<string, FileRecord>();
    for (const cp of cps) for (const f of cp.files) if (!files.has(f.path)) files.set(f.path, f);
    return { files: files.size, commands: cps.reduce((n, c) => n + c.commands, 0), lost: [...files.values()].filter((f) => f.before === "lost").length };
  }

  /**
   * The files against their copies. `turn`: since the latest message that changed files;
   * `conversation`: since each file's first copy.
   */
  async changes(sessionId: string, scope: ChangesScope, folders: FolderMount[]): Promise<TrackedChanges> {
    const s = await this.read(sessionId);
    const latest = [...s.checkpoints].reverse().find((c) => c.files.length);
    const from = scope === "turn" ? latest : s.checkpoints[0];
    const spanStart = from ? s.checkpoints.indexOf(from) : s.checkpoints.length;
    const span = s.checkpoints.slice(spanStart);
    const out: TrackedChanges = { scope, ...(from ? { since: from.ts } : {}), files: [], commands: span.reduce((n, c) => n + c.commands, 0), partial: span.some((c) => c.partial) };
    if (!from) return out;
    for (const r of SnapshotStore.bases(s, from.id).values()) {
      const f = await this.fileChange(sessionId, s, r, folders);
      if (f) out.files.push(f);
    }
    out.files.sort((a, b) => a.path.localeCompare(b.path));
    return out;
  }

  private async fileChange(sessionId: string, s: Store, r: FileRecord, folders: FolderMount[]): Promise<TrackedFile | null> {
    const now = await readOrNull(r.path);
    const base = await this.baseData(sessionId, r);
    const shown = toSandbox(r.path, folders);
    const keep = s.kept[shown];
    const hash = hashOf(now);
    if (base === undefined) {
      // Changed by a command without a copy: shown so the user knows, but it can't go back.
      return { path: shown, status: now === null ? "deleted" : "modified", additions: 0, deletions: 0, binary: true, hunks: [], hash, kept: keep?.file === hash, restorable: false };
    }
    if (base === null && now === null) return null;
    if (base && now && base.equals(now)) return null;
    const status = base === null ? "added" : now === null ? "deleted" : "modified";
    if ((base && isBinary(base)) || (now && isBinary(now))) return { path: shown, status, additions: 0, deletions: 0, binary: true, hunks: [], hash, kept: keep?.file === hash, restorable: true };
    const a = base === null ? [] : textLines(base.toString("utf8")).lines;
    const b = now === null ? [] : textLines(now.toString("utf8")).lines;
    const hunks = diffLines(a, b);
    let additions = 0;
    let deletions = 0;
    for (const h of hunks) for (const l of h.lines) l.kind === "add" ? additions++ : l.kind === "del" && deletions++;
    return {
      path: shown,
      status,
      additions,
      deletions,
      binary: false,
      hunks: hunks.map((h) => ({ header: h.header, lines: h.lines, kept: !!keep?.hunks.includes(hunkKey(h)) })),
      hash,
      kept: keep?.file === hash,
      restorable: true,
    };
  }

  /** Mark a file (as it is now) or one of its hunks as reviewed; Keep never changes a file. */
  keep(sessionId: string, shown: string, hostPath: string, hunk?: number, scope: ChangesScope = "conversation"): Promise<void> {
    return this.change(sessionId, async (s) => {
      const k = (s.kept[shown] ??= { hunks: [] });
      if (hunk === undefined) {
        k.file = hashOf(await readOrNull(hostPath));
        return;
      }
      const h = (await this.hunksOf(sessionId, s, hostPath, scope))?.hunks[hunk];
      if (h && !k.hunks.includes(hunkKey(h))) k.hunks.push(hunkKey(h));
    });
  }

  private async hunksOf(sessionId: string, s: Store, hostPath: string, scope: ChangesScope) {
    const latest = [...s.checkpoints].reverse().find((c) => c.files.length);
    const from = scope === "turn" ? latest?.id : s.checkpoints[0]?.id;
    const r = SnapshotStore.bases(s, from).get(hostPath);
    if (!r) return null;
    const base = await this.baseData(sessionId, r);
    const now = await readOrNull(hostPath);
    if (base === undefined) return { r, base, now, a: [], b: [], nl: true, hunks: [] as LineHunk[] };
    const a = base === null ? [] : textLines(base.toString("utf8")).lines;
    const bt = now === null ? { lines: [], nl: base !== null && base.toString("utf8").endsWith("\n") } : textLines(now.toString("utf8"));
    return { r, base, now, a, b: bt.lines, nl: bt.nl, hunks: diffLines(a, bt.lines) };
  }

  /**
   * Put a file (or one hunk of it) back as its copy has it. Refused with ChangedSinceError when the
   * file isn't what the user saw (`hash`), so an edit made since is never overwritten.
   */
  undo(sessionId: string, hostPath: string, shown: string, hash: string, scope: ChangesScope, hunk?: number): Promise<void> {
    return this.change(sessionId, async (s) => {
      const d = await this.hunksOf(sessionId, s, hostPath, scope);
      if (!d) throw new Error(`No copy of ${shown} to go back to.`);
      if (hashOf(d.now) !== hash) throw new ChangedSinceError(`${shown} changed since it was shown. Look at it again before undoing.`);
      if (d.base === undefined) throw new Error(`A command changed ${shown} and Swan had no copy of it, so it can't be undone.`);
      if (hunk === undefined) await this.writeBack(hostPath, d.base, d.r.mode);
      else {
        const h = d.hunks[hunk];
        if (!h) throw new ChangedSinceError(`That change in ${shown} is no longer there.`);
        const next = revertHunk(d.a, d.b, h);
        await this.writeBack(hostPath, next.length === 0 && d.base === null ? null : Buffer.from(joinLines(next, d.nl), "utf8"), d.r.mode);
      }
      delete s.kept[shown];
    });
  }

  private async writeBack(hostPath: string, data: Buffer | null, mode?: number) {
    if (data === null) {
      await fs.rm(hostPath, { force: true });
      return;
    }
    await fs.mkdir(path.dirname(hostPath), { recursive: true });
    await fs.writeFile(hostPath, data);
    if (mode) await fs.chmod(hostPath, mode).catch(() => {});
  }

  /**
   * Every file as it was before `checkpointId`'s message. Lost files are named, not touched; files in
   * `skip` (edited since the agent left them, and the user chose to keep their edits) are left alone.
   */
  restore(sessionId: string, checkpointId: string, skip: ReadonlySet<string> = new Set()): Promise<{ restored: string[]; lost: string[]; skipped: string[] }> {
    return this.change(sessionId, async (s) => {
      const restored: string[] = [];
      const lost: string[] = [];
      const skipped: string[] = [];
      if (!s.checkpoints.some((c) => c.id === checkpointId)) return { restored, lost, skipped };
      for (const r of SnapshotStore.bases(s, checkpointId).values()) {
        if (skip.has(r.path)) {
          skipped.push(r.path);
          continue;
        }
        const data = await this.baseData(sessionId, r);
        if (data === undefined) {
          lost.push(r.path);
          continue;
        }
        try {
          const now = await readOrNull(r.path);
          if (data === null ? now === null : now?.equals(data)) continue;
          await this.writeBack(r.path, data, r.mode);
          s.left[r.path] = hashOf(data);
          restored.push(r.path);
        } catch (e) {
          log.warn("snapshots", `restore ${r.path}: ${errMsg(e)}`);
          lost.push(r.path);
        }
      }
      return { restored, lost, skipped };
    });
  }

  /** Forget the checkpoints from `checkpointId` on (the conversation was rewound to before it). */
  dropFrom(sessionId: string, checkpointIds: string[]): Promise<void> {
    const ids = new Set(checkpointIds);
    return this.change(sessionId, async (s) => {
      const gone = s.checkpoints.filter((c) => ids.has(c.id));
      s.checkpoints = s.checkpoints.filter((c) => !ids.has(c.id));
      for (const cp of gone) for (const f of cp.files) if (f.blob) await fs.rm(this.blob(sessionId, f.blob), { force: true });
    });
  }

  /** A fork's copy of the checkpoints of the messages it keeps. */
  async copySession(from: string, to: string, keep?: (checkpointId: string) => boolean) {
    const s = await this.read(from);
    const cps = s.checkpoints.filter((c) => !keep || keep(c.id));
    if (!cps.length) return;
    await this.change(to, async (t) => {
      for (const cp of cps) {
        const files: FileRecord[] = [];
        for (const f of cp.files) {
          if (!f.blob) {
            files.push({ ...f });
            continue;
          }
          const id = randomId("b", 10);
          await fs.mkdir(path.dirname(this.blob(to, id)), { recursive: true, mode: 0o700 });
          await fs.copyFile(this.blob(from, f.blob), this.blob(to, id), fsc.COPYFILE_FICLONE).then(
            () => files.push({ ...f, blob: id }),
            () => files.push({ ...f, before: "lost", blob: undefined }),
          );
        }
        t.checkpoints.push({ ...cp, files });
        for (const f of cp.files) if (s.left[f.path] !== undefined) t.left[f.path] = s.left[f.path]!;
      }
    });
  }

  async removeSession(sessionId: string) {
    await this.chains.get(sessionId);
    await this.endWatch(sessionId);
    this.cache.delete(sessionId);
    this.chains.delete(sessionId);
    await fs.rm(this.dir(sessionId), { recursive: true, force: true });
  }

  /** Clones left behind by a crash. */
  async cleanStaging() {
    let names: string[] = [];
    try {
      names = await fs.readdir(this.root());
    } catch {
      return;
    }
    for (const n of names) await fs.rm(path.join(this.root(), n, "staging"), { recursive: true, force: true }).catch(() => {});
  }

  async has(sessionId: string) {
    return exists(this.index(sessionId));
  }
}
