// The suggestion inbox: cards a run posts with suggest(), answered by the user, read back by the run
// with decisions(). Answering wakes the run (RunManager.answer); what an answer does is the run's code.

import { promises as fs } from "node:fs";
import path from "node:path";
import type { Decision, Suggestion } from "@ph/shared";
import { nowIso, randomId, TypedEmitter, writeFileAtomic } from "../util.js";
import { playbookDirs } from "./store.js";

interface Stored extends Suggestion {
  read?: boolean; // the answer went back to the run
}

const KEEP_ANSWERED = 500;
const MAX_COMMENT = 4000;

export class SuggestionInbox extends TypedEmitter<{ changed: [Suggestion[], Suggestion[]] }> {
  private all: Stored[] = [];
  private loaded = false;

  private file() {
    return path.join(playbookDirs.root(), "suggestions.json");
  }

  async load() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      this.all = JSON.parse(await fs.readFile(this.file(), "utf8")) as Stored[];
    } catch {
      this.all = [];
    }
  }

  private async save(added: Suggestion[] = []) {
    const answered = this.all.filter((s) => s.answer);
    if (answered.length > KEEP_ANSWERED) {
      const drop = new Set(answered.slice(0, answered.length - KEEP_ANSWERED).map((s) => s.id));
      this.all = this.all.filter((s) => !drop.has(s.id));
    }
    await fs.mkdir(playbookDirs.root(), { recursive: true, mode: 0o700 });
    await writeFileAtomic(this.file(), JSON.stringify(this.all), 0o600);
    this.emit("changed", this.open(), added);
  }

  /** Open suggestions, oldest first. */
  open(): Suggestion[] {
    return this.all.filter((s) => !s.answer).map(({ read: _r, ...s }) => s);
  }

  /** Post a card. A key this run already used isn't shown again: the earlier card's id comes back. */
  async add(s: Omit<Suggestion, "id" | "createdAt">): Promise<string> {
    await this.load();
    const same = this.all.find((x) => x.runId === s.runId && x.key === s.key);
    if (same) return same.id;
    const sug: Stored = { ...s, id: randomId("sg_", 5), createdAt: nowIso() };
    this.all.push(sug);
    const { read: _r, ...shown } = sug;
    await this.save([shown]);
    return sug.id;
  }

  async answer(id: string, action: string, comment?: string): Promise<Suggestion> {
    await this.load();
    const s = this.all.find((x) => x.id === id);
    if (!s) throw new Error("That suggestion is gone.");
    if (s.answer) throw new Error("That suggestion was already answered.");
    if (!s.actions.some((a) => a.id === action)) throw new Error(`"${action}" isn't one of this suggestion's actions.`);
    const said = comment?.trim().slice(0, MAX_COMMENT);
    s.answer = { action, ...(said ? { comment: said } : {}), at: nowIso() };
    await this.save();
    const { read: _r, ...out } = s;
    return out;
  }

  /** The answers to a run's suggestions since it last asked. */
  async decisions(runId: string): Promise<Decision[]> {
    await this.load();
    const fresh = this.all.filter((s) => s.runId === runId && s.answer && !s.read);
    if (!fresh.length) return [];
    for (const s of fresh) s.read = true;
    await this.save();
    return fresh.map((s) => ({ suggestion: s.id, key: s.key, kind: s.kind, title: s.title, ...s.answer! }));
  }

  /** Answers a run read and then lost in a restart: its next decisions() returns them again. */
  async redeliver(runId: string, ids: string[]) {
    await this.load();
    for (const s of this.all) if (s.runId === runId && ids.includes(s.id)) delete s.read;
    await this.save();
  }

  /** A run ended: its open cards can't be acted on any more. */
  async dropRun(runId: string) {
    await this.load();
    const before = this.all.length;
    this.all = this.all.filter((s) => s.runId !== runId || s.answer);
    if (this.all.length !== before) await this.save();
  }
}
