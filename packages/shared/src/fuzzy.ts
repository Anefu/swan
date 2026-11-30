/**
 * Fuzzy matching for the command palette and @-mentions: the query's characters in order, case
 * ignored. Matches at word starts, in a row, and in the last part of a path score higher; a match
 * in the name beats one spread over the folders. Null when the text doesn't contain the query.
 */
export function fuzzyScore(query: string, text: string): { score: number; at: number[] } | null {
  const q = query.toLowerCase().replace(/\s+/g, "");
  if (!q) return { score: 0, at: [] };
  const t = text.toLowerCase();
  const base = Math.max(text.lastIndexOf("/", text.length - 2) + 1, 0);
  // A plain substring is the best kind of match: take it when there is one.
  const sub = t.indexOf(q, base) >= 0 ? t.indexOf(q, base) : t.indexOf(q);
  if (sub >= 0) {
    const start = sub === 0 || /[\s/._\-]/.test(t[sub - 1]!);
    const at = Array.from({ length: q.length }, (_, i) => sub + i);
    return { score: 100 + q.length * 10 + (start ? 40 : 0) + (sub >= base ? 30 : 0) - sub * 0.1 - text.length * 0.05, at };
  }
  const at: number[] = [];
  let score = 0;
  let j = 0;
  let prev = -2;
  for (let i = 0; i < t.length && j < q.length; i++) {
    if (t[i] !== q[j]) continue;
    const start = i === 0 || /[\s/._\-]/.test(t[i - 1]!) || (text[i] !== t[i] && text[i - 1] === t[i - 1]);
    score += 1 + (start ? 8 : 0) + (i === prev + 1 ? 5 : 0) + (i >= base ? 2 : 0);
    at.push(i);
    prev = i;
    j++;
  }
  if (j < q.length) return null;
  return { score: score - text.length * 0.05, at };
}

/** The items whose text matches, best first; ties keep their order. */
export function fuzzyFilter<T>(query: string, items: T[], text: (x: T) => string, limit = Infinity): { item: T; score: number; at: number[] }[] {
  const out: { item: T; score: number; at: number[]; i: number }[] = [];
  items.forEach((item, i) => {
    const m = fuzzyScore(query, text(item));
    if (m) out.push({ item, ...m, i });
  });
  out.sort((a, b) => b.score - a.score || a.i - b.i);
  return out.slice(0, limit).map(({ i: _i, ...r }) => r);
}
