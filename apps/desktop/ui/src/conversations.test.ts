import { describe, expect, it } from "vitest";
import type { ChatItem, SessionSummary } from "@ph/shared";
import { groupConversations, isEmptyConversation, marker, rowTime } from "./conversations";

const now = new Date(2026, 10, 30, 15, 0).getTime();
const at = (daysAgo: number, hours = 0) => new Date(now - daysAgo * 86_400_000 - hours * 3_600_000).toISOString();
const conv = (id: string, over: Partial<SessionSummary> = {}): SessionSummary =>
  ({ id, personaId: "p", title: id, status: "idle", updatedAt: at(0), createdAt: at(0), messages: 1, ...over }) as SessionSummary;

describe("conversation list", () => {
  it("groups running and waiting ones under Active, the rest by age", () => {
    const list = [conv("old", { updatedAt: at(20) }), conv("today", { updatedAt: at(0, 2) }), conv("run", { status: "running", updatedAt: at(3) }), conv("week", { updatedAt: at(3) }), conv("asks", { updatedAt: at(9) })];
    const groups = groupConversations(list, [{ sessionId: "asks" } as never], now);
    expect(groups.map((g) => [g.name, g.items.map((s) => s.id)])).toEqual([
      ["Active", ["run", "asks"]],
      ["Today", ["today"]],
      ["Previous 7 days", ["week"]],
      ["Older", ["old"]],
    ]);
  });

  it("marks what needs you before what runs, and unread only off screen", () => {
    expect(marker(conv("a", { status: "awaiting_approval" }), [], undefined, false)).toBe("needs-you");
    expect(marker(conv("a", { status: "running" }), [], undefined, false)).toBe("running");
    expect(marker(conv("a", { updatedAt: at(0) }), [], at(1), false)).toBe("unread");
    expect(marker(conv("a", { updatedAt: at(0) }), [], at(1), true)).toBeNull();
    expect(marker(conv("a"), [], undefined, false)).toBeNull();
  });

  it("shows minutes or hours today, then a weekday, then a date", () => {
    expect(rowTime(at(0, 2), now)).toBe("2h");
    expect(rowTime(new Date(now - 5 * 60_000).toISOString(), now)).toBe("5m");
    expect(rowTime(at(2), now)).toMatch(/^\D{2,}/);
    expect(rowTime(at(30), now)).toMatch(/\d/);
  });

  it("lets ⌘N reuse a conversation by its messages, not its title", () => {
    const user = { kind: "user", id: "u", ts: at(0), text: "hi" } as ChatItem;
    expect(isEmptyConversation(conv("a", { title: "Renamed", messages: 0 }))).toBe(true);
    expect(isEmptyConversation(conv("a", { title: "New conversation", messages: 1 }))).toBe(false);
    expect(isEmptyConversation(conv("a", { messages: 0 }), [user])).toBe(false); // the transcript is newer than the summary
    expect(isEmptyConversation(conv("a", { messages: 0, trigger: "schedule x" }))).toBe(false);
    expect(isEmptyConversation(conv("a", { messages: 0, archived: true }))).toBe(false);
    expect(isEmptyConversation(conv("a", { messages: undefined }))).toBe(false); // an older server: never guess
  });
});
