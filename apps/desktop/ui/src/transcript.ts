import type { ChatItem } from "@ph/shared";

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => k in b && same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** The new items, keeping the old object for each that says the same, so only what changed is redrawn. */
export function reuseItems(old: ChatItem[] | undefined, next: ChatItem[]): ChatItem[] {
  if (!old?.length) return next;
  const items = next.map((it, i) => (old[i] && old[i].id === it.id && same(old[i], it) ? old[i] : it));
  return items.length === old.length && items.every((it, i) => it === old[i]) ? old : items;
}

/** How many blocks of a conversation are drawn at first, and added each time you scroll up to them. */
export const BLOCKS = 40;

/** Blocks left out at the top: what was asked for, but never so many that fewer than BLOCKS show. */
export const hiddenBlocks = (wanted: number, total: number) => Math.max(0, Math.min(wanted, total - BLOCKS));
