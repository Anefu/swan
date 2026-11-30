import { promises as fs } from "node:fs";
import path from "node:path";
import { MENTION_INLINE_BYTES, fuzzyFilter, type FolderMount, type Mention, type MentionCandidate, type SessionSummary } from "@ph/shared";
import { IGNORED_DIRS, toHost, toSandbox } from "./snapshots.js";

const INDEX_ENTRIES = 50_000; // files and folders per persona
const INDEX_TTL_MS = 15_000;
const MESSAGE_INLINE_BYTES = 100_000; // all mentioned files' contents in one message

type Entry = { path: string; dir: boolean }; // sandbox path

/** Files and folders of a persona's folders, walked on demand and kept briefly, for @-mentions. */
export class MentionIndex {
  private cache = new Map<string, { at: number; key: string; entries: Promise<Entry[]> }>();

  entries(personaId: string, folders: FolderMount[]): Promise<Entry[]> {
    const key = folders.map((f) => `${f.hostPath}:${f.mountPath}`).join("|");
    const hit = this.cache.get(personaId);
    if (hit && hit.key === key && Date.now() - hit.at < INDEX_TTL_MS) return hit.entries;
    const entries = walk(folders);
    this.cache.set(personaId, { at: Date.now(), key, entries });
    return entries;
  }

  async candidates(personaId: string, folders: FolderMount[], query: string, conversations: SessionSummary[], limit = 12): Promise<MentionCandidate[]> {
    const entries = await this.entries(personaId, folders);
    // Folders show as "api/src/"; files by their path inside the persona's folders.
    const rel = (p: string) => p.replace(/^\/workspace\//, "") + "";
    const files = fuzzyFilter(query, entries, (e) => rel(e.path) + (e.dir ? "/" : ""), limit * 3);
    const out: MentionCandidate[] = files.map((m) => ({ kind: m.item.dir ? "folder" : "file", path: m.item.path, label: rel(m.item.path) + (m.item.dir ? "/" : ""), score: m.score }));
    const convs = fuzzyFilter(query, conversations, (c) => c.title, 5);
    out.push(...convs.map((m) => ({ kind: "conversation" as const, id: m.item.id, label: m.item.title, detail: m.item.updatedAt, score: m.score })));
    // A few of each kind, in their own sections in the app.
    const take = (k: Mention["kind"], n: number) => out.filter((c) => c.kind === k).sort((a, b) => b.score - a.score).slice(0, n);
    return [...take("file", 6), ...take("folder", 3), ...take("conversation", 3)].slice(0, limit);
  }
}

async function walk(folders: FolderMount[]): Promise<Entry[]> {
  const out: Entry[] = [];
  for (const f of folders) {
    out.push({ path: f.mountPath, dir: true });
    const stack: string[] = [f.hostPath];
    while (stack.length && out.length < INDEX_ENTRIES) {
      const dir = stack.shift()!; // breadth first: shallow paths before deep ones when the cap is hit
      let names: import("node:fs").Dirent[];
      try {
        names = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of names) {
        if (IGNORED_DIRS.has(e.name) || out.length >= INDEX_ENTRIES) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          out.push({ path: toSandbox(full, [f]), dir: true });
          stack.push(full);
        } else if (e.isFile()) out.push({ path: toSandbox(full, [f]), dir: false });
      }
    }
  }
  return out;
}

/**
 * What the agent gets for the mentions of a message: each file's path, with its contents when it is
 * a text file of at most MENTION_INLINE_BYTES (and the message's total stays under 100 KB); folders as
 * paths; conversations as a reference it can open with history_read.
 */
export async function resolveMentions(mentions: Mention[], folders: FolderMount[]): Promise<string> {
  const lines: string[] = ["", "Mentioned by the user:"];
  const bodies: string[] = [];
  let budget = MESSAGE_INLINE_BYTES;
  for (const m of mentions.slice(0, 20)) {
    if (m.kind === "conversation" && m.id) {
      lines.push(`- Conversation ${JSON.stringify(m.label)} (id ${m.id}): read it with history_read {"conversation": "${m.id}"}, or search it with history_search.`);
      continue;
    }
    if (!m.path) continue;
    const host = toHost(m.path, folders, false);
    if (m.kind === "folder" || !host) {
      lines.push(`- ${m.kind === "folder" ? "Folder" : "File"} ${m.path}`);
      continue;
    }
    let note = "";
    try {
      const st = await fs.stat(host);
      if (st.size <= MENTION_INLINE_BYTES && st.size <= budget) {
        const data = await fs.readFile(host);
        if (!data.subarray(0, 8000).includes(0)) {
          budget -= data.length;
          bodies.push(`<file path="${m.path}">\n${data.toString("utf8")}\n</file>`);
          note = " (contents below)";
        } else note = " (binary; not included)";
      } else note = ` (${Math.round(st.size / 1024)} KB; not included, read it if you need it)`;
    } catch {
      note = " (not found)";
    }
    lines.push(`- File ${m.path}${note}`);
  }
  return [...lines, ...(bodies.length ? ["", ...bodies] : [])].join("\n");
}

/** The message content with the mentions' text added after the user's words. */
export function withMentions<T extends string | unknown[]>(content: T, resolved: string): T {
  if (typeof content === "string") return (content + "\n" + resolved) as T;
  return [...content, { type: "text", text: resolved }] as unknown as T;
}
