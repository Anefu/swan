/** A paste this long becomes a "Pasted text · N lines" chip instead of filling the message box. */
export const PASTE_LINES = 40;
export const PASTE_CHARS = 4000;

export function lineCount(text: string): number {
  return text.replace(/\n$/, "").split("\n").length;
}

export function isLongPaste(text: string): boolean {
  return text.length >= PASTE_CHARS || lineCount(text) >= PASTE_LINES;
}

export function pasteLabel(text: string): string {
  const n = lineCount(text);
  return n > 1 ? `${n} lines` : `${text.length.toLocaleString()} characters`;
}

/** The message sent: what was typed, then each pasted text, as text. */
export function withPastes(typed: string, pastes: string[]): string {
  return [typed.trim(), ...pastes.map((p) => p.replace(/\s+$/, ""))].filter(Boolean).join("\n\n");
}

// ---------- prompt history ----------

export const HISTORY_MAX = 100;

/** Add a sent prompt as the newest; the same prompt again moves to the end instead of repeating. */
export function remember(list: string[], prompt: string, max = HISTORY_MAX): string[] {
  const p = prompt.trim();
  if (!p) return list;
  return [...list.filter((x) => x !== p), p].slice(-max);
}

/**
 * ↑ and ↓ through earlier prompts. `at` is the index shown (null: the draft, not browsing). ↑ goes
 * older, ↓ newer; ↓ past the newest returns to the draft (null). Returns the new index and its text.
 */
export function browse(list: string[], at: number | null, dir: "up" | "down"): { at: number | null; text: string } | null {
  if (!list.length) return null;
  if (dir === "up") {
    const next = at === null ? list.length - 1 : Math.max(0, at - 1);
    return { at: next, text: list[next]! };
  }
  if (at === null) return null;
  if (at >= list.length - 1) return { at: null, text: "" };
  return { at: at + 1, text: list[at + 1]! };
}

/** Ctrl+R: earlier prompts containing the query, newest first. */
export function searchHistory(list: string[], query: string, limit = 8): string[] {
  const q = query.trim().toLowerCase();
  const out: string[] = [];
  for (let i = list.length - 1; i >= 0 && out.length < limit; i--) if (!q || list[i]!.toLowerCase().includes(q)) out.push(list[i]!);
  return out;
}
