// How long runs waited for the user: PH_HOME/playbooks/waits.jsonl, one line each time. It shows what
// to pre-approve, or to ask about less.

import { promises as fs } from "node:fs";
import path from "node:path";
import type { GoalWaits } from "@ph/shared";
import { errMsg, log, writeFileAtomic } from "../util.js";
import type { Wait } from "./runner.js";
import { playbookDirs } from "./store.js";

const KEEP_MS = 60 * 86_400_000;

export class WaitLog {
  private list: Wait[] | null = null;
  private tail: Promise<void> = Promise.resolve();

  private file() {
    return path.join(playbookDirs.root(), "waits.jsonl");
  }

  private async load(): Promise<Wait[]> {
    if (this.list) return this.list;
    const text = await fs.readFile(this.file(), "utf8").catch(() => "");
    const all = text.split("\n").flatMap((l) => {
      try {
        return l.trim() ? [JSON.parse(l) as Wait] : [];
      } catch {
        return []; // a line cut short by a crash
      }
    });
    const kept = all.filter((w) => Date.parse(w.since) + w.ms > Date.now() - KEEP_MS);
    if (kept.length < all.length) await writeFileAtomic(this.file(), kept.map((w) => JSON.stringify(w) + "\n").join(""), 0o600);
    return (this.list = kept);
  }

  add(w: Wait): Promise<void> {
    this.tail = this.tail.then(async () => {
      (await this.load()).push(w);
      await fs.mkdir(playbookDirs.root(), { recursive: true, mode: 0o700 });
      await fs.appendFile(this.file(), JSON.stringify(w) + "\n", { mode: 0o600 });
    }).catch((e) => log.warn("playbooks", errMsg(e)));
    return this.tail;
  }

  /** The waits that ended in the last `days`, by what was asked, longest total first. */
  async summary(days: number): Promise<GoalWaits> {
    await this.tail;
    const from = Date.now() - days * 86_400_000;
    const rows = new Map<string, { w: Wait; ms: number[] }>();
    let totalMs = 0;
    for (const w of await this.load()) {
      if (Date.parse(w.since) + w.ms < from) continue;
      totalMs += w.ms;
      const what = w.kind === "question" ? "Questions" : w.kind === "stuck" ? "Stuck" : w.kind === "paused" ? "Paused on an error" : w.what;
      const row = rows.get(`${w.kind}/${what}`) ?? { w: { ...w, what }, ms: [] };
      row.ms.push(w.ms);
      rows.set(`${w.kind}/${what}`, row);
    }
    return {
      days,
      totalMs,
      rows: [...rows.values()]
        .map(({ w, ms }) => {
          const s = [...ms].sort((a, b) => a - b);
          return { what: w.what, kind: w.kind, ...(w.command ? { command: true } : {}), times: s.length, typicalMs: s[Math.floor((s.length - 1) / 2)]!, totalMs: s.reduce((a, b) => a + b, 0) };
        })
        .sort((a, b) => b.totalMs - a.totalMs),
    };
  }
}
