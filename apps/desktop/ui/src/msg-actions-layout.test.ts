import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// A message's actions once sat in the gap below it and, even when invisible, took clicks meant for
// the next item ("View live output", a line's chevron). They must stay in the message's own space.
const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({ selector: m[1]!.trim(), body: m[2]! }));
const of = (selector: string) => rules.filter((r) => r.selector.split(",").some((s) => s.trim() === selector));

describe("message actions", () => {
  it("take no clicks while hidden", () => {
    const base = of(".msg-actions");
    expect(base.some((r) => /pointer-events:\s*none/.test(r.body) && /opacity:\s*0/.test(r.body))).toBe(true);
  });

  it("never hang below the message over the next item", () => {
    for (const r of rules.filter((x) => x.selector.includes(".msg-actions") && /position:\s*absolute/.test(x.body))) {
      expect(r.body, r.selector).not.toMatch(/top:\s*100%/);
      expect(r.body, r.selector).toMatch(/bottom:\s*0/);
    }
    // An answer's actions are in the flow, in a row of their own.
    expect(of(".msg-model > .msg-actions").every((r) => !/position:\s*absolute/.test(r.body))).toBe(true);
  });

  it("only take clicks while shown", () => {
    const shown = rules.filter((r) => /opacity:\s*1/.test(r.body) && r.selector.includes(".msg-actions"));
    expect(shown.length).toBeGreaterThan(0);
    for (const r of shown) expect(r.body, r.selector).toMatch(/pointer-events:\s*auto/);
  });
});
