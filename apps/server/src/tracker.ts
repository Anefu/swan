import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import path from "node:path";
import { RUN_LIVE, type RunSummary, type TrackerItem, type TrackStatus } from "@ph/shared";
import YAML from "yaml";
import { z } from "zod";
import { paths } from "./settings.js";
import { errMsg, log, writeFileAtomic } from "./util.js";

export const TRACK_STATUSES = ["in_progress", "waiting", "done", "dropped"] as const;

const ItemSchema = z.object({
  url: z.string().url(),
  title: z.string(),
  kind: z.string(),
  status: z.enum(TRACK_STATUSES),
  note: z.string().optional(),
  created: z.string(),
  updated: z.string(),
  itemId: z.string().optional(),
  runId: z.string().optional(),
  history: z.array(z.object({ at: z.string(), status: z.enum(TRACK_STATUSES), by: z.enum(["agent", "user"]) })).default([]),
});
const FileSchema = z.object({ items: z.array(ItemSchema).default([]) });

export interface TrackInput {
  url: string;
  title?: string;
  kind?: string;
  status?: TrackStatus;
  note?: string;
  itemId?: string;
  runId?: string;
}

/** Each persona's tracked work items, in ~/.swan/tracker/<persona>.yaml. Emits "changed" (personaId). */
export class TrackerStore extends EventEmitter {
  private cache = new Map<string, TrackerItem[]>();
  private reading = new Map<string, Promise<TrackerItem[]>>();
  private chain = new Map<string, Promise<unknown>>();

  private file(personaId: string) {
    return path.join(paths.home, "tracker", `${personaId}.yaml`);
  }

  /** Read once: a second reader waits for the first, so a slow read can't put back what was there before a change. */
  async list(personaId: string): Promise<TrackerItem[]> {
    const hit = this.cache.get(personaId);
    if (hit) return hit;
    let reading = this.reading.get(personaId);
    if (!reading) this.reading.set(personaId, (reading = this.read(personaId).finally(() => this.reading.delete(personaId))));
    return reading;
  }

  private async read(personaId: string): Promise<TrackerItem[]> {
    let items: TrackerItem[] = [];
    try {
      const r = FileSchema.safeParse(YAML.parse(await fs.readFile(this.file(personaId), "utf8")) ?? {});
      if (!r.success) throw new Error(`${r.error.issues[0]?.path.join(".")} ${r.error.issues[0]?.message}`);
      items = r.data.items;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        // The next change writes the file anew: what is in this one is kept beside it.
        const kept = `${this.file(personaId)}.unreadable-${Date.now()}`;
        await fs.copyFile(this.file(personaId), kept).catch(() => {});
        log.warn("tracker", `${personaId}: ${errMsg(e)}; starting empty, the old file is ${kept}`);
      }
    }
    this.cache.set(personaId, items);
    return items;
  }

  /** Changes run one at a time per persona, each reading the latest list. */
  private change<T>(personaId: string, fn: (items: TrackerItem[]) => T): Promise<T> {
    const run = (this.chain.get(personaId) ?? Promise.resolve()).then(async () => {
      const items = [...(await this.list(personaId))];
      const out = fn(items);
      this.cache.set(personaId, items);
      await fs.mkdir(path.dirname(this.file(personaId)), { recursive: true });
      await writeFileAtomic(this.file(personaId), YAML.stringify({ items }), 0o644);
      this.emit("changed", personaId);
      return out;
    });
    this.chain.set(personaId, run.catch(() => {}));
    return run;
  }

  /** Add an item, or update the one with the same URL. */
  track(personaId: string, i: TrackInput, by: "agent" | "user"): Promise<{ item: TrackerItem; added: boolean }> {
    const url = new URL(i.url).toString();
    return this.change(personaId, (items) => {
      const now = new Date().toISOString();
      const at = items.findIndex((x) => x.url === url);
      if (at < 0) {
        const status = i.status ?? "in_progress";
        const item: TrackerItem = {
          url,
          title: i.title?.trim() || url,
          kind: i.kind?.trim().toLowerCase() || "item",
          status,
          ...(i.note ? { note: i.note } : {}),
          created: now,
          updated: now,
          ...(i.itemId ? { itemId: i.itemId } : {}),
          ...(i.runId ? { runId: i.runId } : {}),
          history: [{ at: now, status, by }],
        };
        items.unshift(item);
        return { item, added: true };
      }
      const old = items[at]!;
      const item: TrackerItem = {
        ...old,
        ...(i.title?.trim() ? { title: i.title.trim() } : {}),
        ...(i.kind?.trim() ? { kind: i.kind.trim().toLowerCase() } : {}),
        ...(i.note !== undefined ? { note: i.note } : {}),
        ...(i.status ? { status: i.status } : {}),
        ...(i.runId ? { runId: i.runId } : {}),
        updated: now,
        history: i.status && i.status !== old.status ? [...old.history, { at: now, status: i.status, by }].slice(-50) : old.history,
      };
      items[at] = item;
      return { item, added: false };
    });
  }

  remove(personaId: string, url: string): Promise<boolean> {
    return this.change(personaId, (items) => {
      const at = items.findIndex((x) => x.url === url);
      if (at >= 0) items.splice(at, 1);
      return at >= 0;
    });
  }

  async removePersona(personaId: string) {
    this.cache.delete(personaId);
    await fs.rm(this.file(personaId), { force: true });
  }
}

/**
 * A goal's merge request is in the tracker, with its ticket, so it can still be found once the goal itself is
 * removed. Called with every change of a run; the tracker hears of those that matter to it.
 */
export function goalFollower(tracker: TrackerStore): (run: RunSummary) => void {
  const told = new Map<string, string>();
  return (run) => {
    const link = run.goal?.link;
    if (!link || !URL.canParse(link.url)) return;
    const live = RUN_LIVE.includes(run.status);
    const { title } = run.goal!;
    const item: TrackInput = {
      url: link.url,
      title: run.key && !title.includes(run.key) ? `${run.key} ${title}` : title,
      kind: /\/merge_requests\//.test(link.url) ? "mr" : /\/pull\//.test(link.url) ? "pr" : "goal",
      status: live ? (run.waitingOn ? "waiting" : "in_progress") : run.status === "done" ? "done" : "dropped",
      runId: run.id,
    };
    const now = JSON.stringify(item);
    if (told.get(run.id) === now) return;
    told.set(run.id, now);
    const url = new URL(item.url).toString();
    void (async () => {
      const old = (await tracker.list(run.personaId)).find((x) => x.url === url);
      // After a restart it is all said again: what is there already stays, and so does what the user made of an ended one.
      if (old?.runId === run.id && ((old.status === item.status && old.title === item.title) || (!live && old.history.at(-1)?.by === "user"))) return;
      await tracker.track(run.personaId, item, "agent");
    })().catch((e) => log.warn("tracker", errMsg(e)));
  };
}
