// The conversation list: which group a conversation is in, its marker and its time, and when ⌘N
// may reuse one. Pure, so it is tested without the app.
import type { ChatItem, PendingApproval, SessionSummary } from "@ph/shared";

export type Marker = "running" | "needs-you" | "unread" | null;
export type GroupName = "Active" | "Today" | "Previous 7 days" | "Older";
const ORDER: GroupName[] = ["Active", "Today", "Previous 7 days", "Older"];

const DAY = 86_400_000;
const startOfDay = (t: number) => {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

export function needsYou(s: SessionSummary, approvals: PendingApproval[]): boolean {
  return s.status === "awaiting_approval" || approvals.some((a) => a.sessionId === s.id);
}

export function marker(s: SessionSummary, approvals: PendingApproval[], seen: string | undefined, current: boolean): Marker {
  if (needsYou(s, approvals)) return "needs-you";
  if (s.status === "running" || s.status === "starting") return "running";
  if (!current && seen !== undefined && s.updatedAt > seen) return "unread";
  return null;
}

/** Spacing-only groups, newest first in each: running and waiting ones under Active. */
export function groupConversations(
  list: SessionSummary[],
  approvals: PendingApproval[],
  now: number,
): { name: GroupName; items: SessionSummary[] }[] {
  const today = startOfDay(now);
  const groups = new Map<GroupName, SessionSummary[]>();
  for (const s of [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    const t = Date.parse(s.updatedAt);
    const active = needsYou(s, approvals) || s.status === "running" || s.status === "starting";
    const name: GroupName = active ? "Active" : t >= today ? "Today" : t >= today - 7 * DAY ? "Previous 7 days" : "Older";
    groups.set(name, [...(groups.get(name) ?? []), s]);
  }
  return ORDER.filter((n) => groups.has(n)).map((name) => ({ name, items: groups.get(name)! }));
}

/** "now", "5m", "2h" today; a weekday this week; a date before. */
export function rowTime(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  if (t >= startOfDay(now)) {
    const m = Math.round((now - t) / 60_000);
    return m < 1 ? "now" : m < 60 ? `${m}m` : `${Math.round(m / 60)}h`;
  }
  if (t >= startOfDay(now) - 7 * DAY) return new Date(t).toLocaleDateString(undefined, { weekday: "short" });
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function matchesQuery(s: SessionSummary, query: string): boolean {
  const q = query.trim().toLowerCase();
  return !q || s.title.toLowerCase().includes(q);
}

/** Nothing said in it yet, so ⌘N opens it again rather than starting another. Never a scheduled run. */
export function isEmptyConversation(s: SessionSummary, items?: ChatItem[]): boolean {
  if (s.trigger || s.archived || s.runId) return false;
  if (items) return !items.some((it) => it.kind === "user");
  return s.messages === 0;
}
