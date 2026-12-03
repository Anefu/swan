import { fuzzyFilter } from "@ph/shared";

export type PaletteGroup = "Recent" | "Playbooks" | "Goals" | "Conversations" | "Actions" | "Personas" | "Settings";

export interface PaletteItem {
  id: string; // stable, for "recent": "c:<session>", "a:new", "p:<persona>", "s:<persona>:<section>"
  group: Exclude<PaletteGroup, "Recent">;
  label: string;
  detail?: string; // a conversation's persona and date, a setting's persona
  hint?: string; // its shortcut
  keywords?: string; // more words it is found by
  icon: "chat" | "action" | "persona" | "settings" | "rewind" | "diff" | "plus" | "play";
  ts?: string; // a conversation's last change: newest first when nothing is typed
}

export interface PaletteSection {
  group: PaletteGroup;
  items: (PaletteItem & { at?: number[] })[];
}

const LIMIT: Record<PaletteItem["group"], number> = { Playbooks: 4, Goals: 6, Conversations: 6, Actions: 5, Personas: 4, Settings: 5 };
const ORDER: PaletteItem["group"][] = ["Playbooks", "Goals", "Conversations", "Actions", "Personas", "Settings"];

/**
 * The palette's sections for what was typed. Nothing typed: recent picks first, then the actions,
 * the latest conversations and the personas. Typed: each group's fuzzy matches, the group with the
 * best match first, so Enter takes the best one.
 */
export function searchPalette(query: string, items: PaletteItem[], recent: string[]): PaletteSection[] {
  const q = query.trim();
  if (!q) {
    const byId = new Map(items.map((i) => [i.id, i]));
    const rec = recent.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : [])).slice(0, 5);
    const seen = new Set(rec.map((i) => i.id));
    const of = (g: PaletteItem["group"]) => items.filter((i) => i.group === g && !seen.has(i.id));
    const newest = (g: PaletteItem["group"]) => of(g).sort((a, b) => (b.ts ?? "").localeCompare(a.ts ?? ""));
    return [
      { group: "Recent" as const, items: rec },
      { group: "Actions" as const, items: of("Actions").slice(0, 6) },
      { group: "Goals" as const, items: newest("Goals").slice(0, 4) },
      { group: "Conversations" as const, items: newest("Conversations").slice(0, 5) },
      { group: "Personas" as const, items: of("Personas").slice(0, 6) },
    ].filter((s) => s.items.length);
  }
  const recentBoost = (id: string) => (recent.includes(id) ? 8 - Math.min(recent.indexOf(id), 7) : 0);
  const sections = ORDER.map((g) => {
    const found = items
      .filter((i) => i.group === g)
      .flatMap((item) => {
        // The label matches fuzzily; the extra keywords only as written, so stray letters don't match.
        const m = fuzzyFilter(q, [item], (i) => i.label)[0];
        if (m) return [m];
        return item.keywords?.toLowerCase().includes(q.toLowerCase()) ? [{ item, score: 40, at: [] as number[] }] : [];
      })
      .map((m) => ({ ...m, score: m.score + recentBoost(m.item.id) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, LIMIT[g]);
    return { group: g, items: found.map((m) => ({ ...m.item, at: m.at.filter((i) => i < m.item.label.length) })), best: found[0]?.score ?? -Infinity };
  }).filter((s) => s.items.length);
  sections.sort((a, b) => b.best - a.best);
  return sections.map(({ best: _b, ...s }) => s);
}

/** Recent picks, newest first, without repeats. */
export function remember(recent: string[], id: string, max = 12): string[] {
  return [id, ...recent.filter((x) => x !== id)].slice(0, max);
}
