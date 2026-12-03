import { describe, expect, it } from "vitest";
import { MemoryStore } from "./memory.js";

describe("the memory brief", () => {
  const add = (m: MemoryStore, content: string, pinned = false) => m.add("brief", { content, type: "observation", origin: "observation", sources: [], pinned, by: "agent" });

  it("leaves out only what doesn't fit, and starts with what is about the step", async () => {
    const m = new MemoryStore();
    await add(m, "The payouts service needs a seeded database for its e2e tests");
    await add(m, "Pinned: never push to main", true);
    for (let i = 0; i < 6; i++) await add(m, `The billing service has note ${i} about its deploys`);
    await add(m, "long ".repeat(700));
    const lines = (s: string) => s.split("\n").map((l) => l.replace(/^- \[\w+\] \(\w+\) /, ""));
    const recent = lines(await m.brief("brief", 600));
    expect(recent[0]).toMatch(/^Pinned/);
    expect(recent[1]).toMatch(/billing/);
    expect(recent.join()).not.toContain("payouts");
    const about = lines(await m.brief("brief", 600, "Add a refund to the payouts service"));
    expect(about.slice(0, 2)).toEqual(["Pinned: never push to main", "The payouts service needs a seeded database for its e2e tests"]);
  });
});

describe("a memory the user rewrote", () => {
  it("is theirs from then on", async () => {
    const m = new MemoryStore();
    const r = await m.add("own", { content: "Deploy with make deploy", type: "observation", origin: "observation", sources: [], by: "agent" });
    await m.edit("own", r.id, { content: "Never deploy without asking me" });
    expect((await m.get("own", r.id))!.origin).toBe("user");
  });
});
