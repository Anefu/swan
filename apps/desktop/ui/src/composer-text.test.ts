import { describe, expect, it } from "vitest";
import { browse, isLongPaste, pasteLabel, remember, searchHistory, withPastes } from "./composer-text";
import { tokenize } from "./highlight";

describe("long pastes", () => {
  it("become a chip from 40 lines or 4,000 characters", () => {
    expect(isLongPaste("a\n".repeat(39))).toBe(false);
    expect(isLongPaste("a\n".repeat(40))).toBe(true);
    expect(isLongPaste("x".repeat(3999))).toBe(false);
    expect(isLongPaste("x".repeat(4000))).toBe(true);
  });

  it("are labelled by lines, or characters for one long line", () => {
    expect(pasteLabel("a\n".repeat(240))).toBe("240 lines");
    expect(pasteLabel("x".repeat(5000))).toBe("5,000 characters");
  });

  it("are sent as text after what was typed", () => {
    expect(withPastes("  Same timeout?  ", ["line 1\nline 2\n\n"])).toBe("Same timeout?\n\nline 1\nline 2");
    expect(withPastes("", ["a", "b"])).toBe("a\n\nb");
    expect(withPastes("hi", [])).toBe("hi");
  });
});

describe("prompt history", () => {
  it("keeps sent prompts newest last, without repeats, up to a limit", () => {
    let h: string[] = [];
    for (const p of ["one", "two", " one ", "", "three"]) h = remember(h, p);
    expect(h).toEqual(["two", "one", "three"]);
    expect(remember(["a", "b", "c"], "d", 3)).toEqual(["b", "c", "d"]);
  });

  it("goes older with up, newer with down, and back to the draft past the newest", () => {
    const h = ["one", "two", "three"];
    expect(browse(h, null, "up")).toEqual({ at: 2, text: "three" });
    expect(browse(h, 2, "up")).toEqual({ at: 1, text: "two" });
    expect(browse(h, 0, "up")).toEqual({ at: 0, text: "one" });
    expect(browse(h, 1, "down")).toEqual({ at: 2, text: "three" });
    expect(browse(h, 2, "down")).toEqual({ at: null, text: "" });
    expect(browse(h, null, "down")).toBeNull();
    expect(browse([], null, "up")).toBeNull();
  });

  it("searches newest first", () => {
    expect(searchHistory(["npm test", "git status", "npm run build"], "npm")).toEqual(["npm run build", "npm test"]);
  });
});

describe("code highlighting", () => {
  const kinds = (code: string, lang?: string) => tokenize(code, lang).filter((t) => t.kind !== "plain").map((t) => [t.kind, t.text]);

  it("marks keywords, strings, numbers and comments by language", () => {
    expect(kinds('const x = "hi"; // note', "ts")).toEqual([["kw", "const"], ["str", '"hi"'], ["com", "// note"]]);
    expect(kinds("def f(n):\n  return n + 10  # ten", "python")).toEqual([["kw", "def"], ["kw", "return"], ["num", "10"], ["com", "# ten"]]);
    expect(kinds("SELECT id FROM t -- all", "sql")).toEqual([["kw", "SELECT"], ["kw", "FROM"], ["com", "-- all"]]);
  });

  it("keeps the text whole and leaves unknown prose alone", () => {
    const code = "it's 3 o'clock, see http://x.y/#a";
    expect(tokenize(code).map((t) => t.text).join("")).toBe(code);
    expect(kinds("echo $HOME#not-a-comment", "sh")).toEqual([["kw", "echo"]]);
  });
});
