import type { ChangeLine } from "@ph/shared";

/** One hunk of a line diff: lines [oldStart, oldStart+oldLines) of a became [newStart, newStart+newLines) of b (0-based). */
export interface LineHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  header: string;
  lines: ChangeLine[];
}

const MAX_EDITS = 1500; // past this the middle shows as one replacement

/**
 * Lines of a text, the last one empty when the text ends with a newline, so that join("\n") gives
 * the exact text back.
 */
export const splitLines = (text: string) => text.split("\n");

/** Lines without the empty one after a final newline, and whether there was one. */
export function textLines(text: string): { lines: string[]; nl: boolean } {
  if (!text) return { lines: [], nl: false };
  const nl = text.endsWith("\n");
  return { lines: (nl ? text.slice(0, -1) : text).split("\n"), nl };
}
export const joinLines = (lines: string[], nl: boolean) => (lines.length ? lines.join("\n") + (nl ? "\n" : "") : "");

type Op = { kind: "ctx" | "del" | "add"; a: number; b: number };

/** Myers' O(ND) diff over the middle that differs, as edit operations. */
function ops(a: string[], b: string[]): Op[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const out: Op[] = [];
  for (let i = 0; i < pre; i++) out.push({ kind: "ctx", a: i, b: i });
  const A = a.slice(pre, a.length - suf);
  const B = b.slice(pre, b.length - suf);
  out.push(...middle(A, B).map((o) => ({ ...o, a: o.a + pre, b: o.b + pre })));
  for (let i = 0; i < suf; i++) out.push({ kind: "ctx", a: a.length - suf + i, b: b.length - suf + i });
  return out;
}

function middle(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const replace = (): Op[] => [...a.map((_, i): Op => ({ kind: "del", a: i, b: 0 })), ...b.map((_, j): Op => ({ kind: "add", a: n, b: j }))];
  if (!n || !m) return replace();
  const max = Math.min(n + m, MAX_EDITS);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!) ? v[off + k + 1]! : v[off + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) return replace();
  // Walk back through the trace.
  const rev: Op[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const pv = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && pv[off + k - 1]! < pv[off + k + 1]!) ? k + 1 : k - 1;
    const prevX = pv[off + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) rev.push({ kind: "ctx", a: --x, b: --y });
    if (x === prevX) rev.push({ kind: "add", a: x, b: --y });
    else rev.push({ kind: "del", a: --x, b: y });
  }
  while (x > 0 && y > 0) rev.push({ kind: "ctx", a: --x, b: --y });
  return rev.reverse();
}

/** Hunks with `context` lines around each change, as `diff -u` makes them. */
export function diffLines(a: string[], b: string[], context = 3): LineHunk[] {
  const all = ops(a, b);
  const hunks: LineHunk[] = [];
  let i = 0;
  while (i < all.length) {
    if (all[i]!.kind === "ctx") {
      i++;
      continue;
    }
    // A run of changes and the context between them, while the gaps are short enough to join.
    let start = i;
    for (let c = 0; c < context && start > 0 && all[start - 1]!.kind === "ctx"; c++) start--;
    let end = i;
    for (;;) {
      while (end < all.length && all[end]!.kind !== "ctx") end++;
      let gap = end;
      while (gap < all.length && all[gap]!.kind === "ctx") gap++;
      if (gap < all.length && gap - end <= context * 2) end = gap;
      else break;
    }
    let stop = end;
    for (let c = 0; c < context && stop < all.length && all[stop]!.kind === "ctx"; c++) stop++;
    const slice = all.slice(start, stop);
    const first = slice[0]!;
    const oldStart = first.a;
    const newStart = first.b;
    const oldLines = slice.filter((o) => o.kind !== "add").length;
    const newLines = slice.filter((o) => o.kind !== "del").length;
    hunks.push({
      oldStart,
      oldLines,
      newStart,
      newLines,
      header: `@@ -${oldStart + 1},${oldLines} +${newStart + 1},${newLines} @@`,
      lines: slice.map((o): ChangeLine => (o.kind === "ctx" ? { kind: "ctx", old: o.a + 1, new: o.b + 1, text: a[o.a]! } : o.kind === "del" ? { kind: "del", old: o.a + 1, text: a[o.a]! } : { kind: "add", new: o.b + 1, text: b[o.b]! })),
    });
    i = stop;
  }
  return hunks;
}

/** `b` with one hunk of diffLines(a, b) put back as it was in `a`. */
export function revertHunk(a: string[], b: string[], h: LineHunk): string[] {
  return [...b.slice(0, h.newStart), ...a.slice(h.oldStart, h.oldStart + h.oldLines), ...b.slice(h.newStart + h.newLines)];
}
