import { LIVE_OUTPUT_INTERVAL_MS, LIVE_OUTPUT_MAX, type LiveOutput } from "@ph/shared";
import { Redactor } from "../proxy/egress.js";

export type OutputStream = "stdout" | "stderr";

/**
 * A running command's output on its way to the window: batched (one message per interval), only
 * the last `max` characters kept, and with any known credential value rewritten to its label first.
 * Text that could be the start of a value is held back until the rest arrives, so no part of one
 * is ever sent. The command's result is untouched: this is only what the window shows meanwhile.
 */
export class LiveOutputBuffer {
  private pending: Record<OutputStream, string> = { stdout: "", stderr: "" };
  private tail = "";
  private dropped = 0;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  private redactor: Redactor | null;
  private secrets: string[];
  private intervalMs: number;
  private max: number;

  constructor(
    private emit: (text: string, dropped: number) => void,
    opts: { values?: { secret: string; placeholder: string }[]; intervalMs?: number; max?: number } = {},
  ) {
    const pairs = opts.values?.length ? Redactor.pairs(opts.values) : [];
    this.redactor = pairs.length ? new Redactor(pairs) : null;
    this.secrets = pairs.map((p) => p.secret.toString());
    this.intervalMs = opts.intervalMs ?? LIVE_OUTPUT_INTERVAL_MS;
    this.max = opts.max ?? LIVE_OUTPUT_MAX;
  }

  push(stream: OutputStream, text: string) {
    if (this.closed || !text) return;
    let p = this.pending[stream] + text;
    // A flood between two sends: only the end of it can be shown anyway.
    if (p.length > 2 * this.max) {
      const cut = this.safeCut(p, p.length - this.max, "after");
      this.dropped += cut;
      p = p.slice(cut);
    }
    this.pending[stream] = p;
    this.timer ??= setTimeout(() => this.flush(), this.intervalMs);
  }

  /** What a window that opens the conversation now should show. */
  snapshot(): LiveOutput {
    return { text: this.tail, dropped: this.dropped };
  }

  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  flush() {
    this.timer = null;
    if (this.closed) return;
    let delta = "";
    for (const s of ["stdout", "stderr"] as const) {
      const p = this.pending[s];
      if (!p) continue;
      const cut = this.safeCut(p, p.length - this.heldBack(p), "before");
      this.pending[s] = p.slice(cut);
      const out = p.slice(0, cut);
      delta += this.redactor ? this.redactor.text(out) : out;
    }
    if (!delta) return;
    this.tail += delta;
    if (this.tail.length > this.max) {
      this.dropped += this.tail.length - this.max;
      this.tail = this.tail.slice(-this.max);
    }
    this.emit(delta.length > this.max ? delta.slice(-this.max) : delta, this.dropped);
  }

  /** How many characters at the end of `p` could be the start of a value still arriving. */
  private heldBack(p: string): number {
    let hold = 0;
    for (const s of this.secrets) for (let k = Math.min(s.length - 1, p.length); k > hold; k--) if (p.endsWith(s.slice(0, k))) hold = k;
    return hold;
  }

  /** `cut` moved so it never splits a value: to its start ("before") or past its end ("after"). */
  private safeCut(p: string, cut: number, dir: "before" | "after"): number {
    for (let moved = true; moved; ) {
      moved = false;
      for (const s of this.secrets) {
        for (let i = p.indexOf(s, Math.max(0, cut - s.length + 1)); i !== -1 && i < cut; i = p.indexOf(s, i + 1)) {
          if (i + s.length > cut) {
            cut = dir === "before" ? i : i + s.length;
            moved = true;
            break;
          }
        }
      }
    }
    return Math.max(0, cut);
  }
}
