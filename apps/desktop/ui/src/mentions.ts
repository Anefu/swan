import type { Mention } from "@ph/shared";

/** The `@query` the caret is in, if any: where it starts and what was typed after the @. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const m = /(^|[\s(])@([^\s@]*)$/.exec(text.slice(0, caret));
  if (!m) return null;
  return { start: caret - m[2]!.length - 1, query: m[2]! };
}

/** The text with `@query` replaced by the picked mention's short name, and where the caret goes. */
export function insertMention(text: string, at: { start: number; query: string }, m: Mention): { text: string; caret: number } {
  const name = `@${shortName(m)} `;
  const end = at.start + 1 + at.query.length;
  const rest = text.slice(end).replace(/^ /, "");
  return { text: text.slice(0, at.start) + name + rest, caret: at.start + name.length };
}

export function shortName(m: Mention): string {
  if (m.kind === "conversation") return m.label;
  const parts = (m.path ?? m.label).replace(/\/$/, "").split("/");
  return parts.at(-1)! + (m.kind === "folder" ? "/" : "");
}

const sameMention = (a: Mention, b: Mention) => a.kind === b.kind && (a.kind === "conversation" ? a.id === b.id : a.path === b.path);
export const addMention = (list: Mention[], m: Mention) => (list.some((x) => sameMention(x, m)) ? list : [...list, m]);
