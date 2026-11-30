import { describe, expect, it } from "vitest";
import { addMention, insertMention, mentionQuery, shortName } from "./mentions";

describe("@-mentions in the message box", () => {
  it("finds the @query at the caret, not an email address", () => {
    expect(mentionQuery("Compare with @pay", 17)).toEqual({ start: 13, query: "pay" });
    expect(mentionQuery("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionQuery("mail me@example.com", 19)).toBeNull();
    expect(mentionQuery("Compare with @pay and", 21)).toBeNull();
  });

  it("puts the short name in place of the query and adds each mention once", () => {
    const m = { kind: "file" as const, path: "/workspace/payments-api/config/pool.ts", label: "payments-api/config/pool.ts" };
    const at = mentionQuery("Compare with @pay now", 17)!;
    expect(insertMention("Compare with @pay now", at, m)).toEqual({ text: "Compare with @pool.ts now", caret: 22 });
    expect(shortName({ kind: "folder", path: "/workspace/api/src", label: "api/src/" })).toBe("src/");
    expect(shortName({ kind: "conversation", id: "s1", label: "Pool alerts" })).toBe("Pool alerts");
    expect(addMention(addMention([], m), { ...m })).toHaveLength(1);
  });
});
