/**
 * A small offline highlighter for code blocks: comments, strings, numbers and keywords, by language
 * family. Good enough to read by, not a parser; unknown languages get strings, numbers and both kinds
 * of comment that are unambiguous.
 */
export type TokenKind = "com" | "str" | "num" | "kw" | "plain";
export interface Token {
  kind: TokenKind;
  text: string;
}

type Family = { hash: boolean; slash: boolean; dash: boolean; keywords: Set<string> };

const words = (s: string) => new Set(s.split(/\s+/).filter(Boolean));

const C_LIKE = words(`
  abstract as async await break case catch class const continue debugger default delete do else enum export extends
  false final finally for from func function go if impl implements import in instanceof interface let match mod mut
  new nil null package private protected pub public readonly return self static struct super switch this throw
  trait true try type typeof undefined var void where while with yield fn use crate defer chan map range select
`);
const PYTHON = words(`
  and as assert async await break class continue def del elif else except False finally for from global if import in is
  lambda None nonlocal not or pass raise return self True try while with yield match case
`);
const SHELL = words(`
  if then else elif fi for while until do done case esac in function return local export readonly unset set shift
  echo exit source cd true false
`);
const SQL = words(`
  select from where and or not insert into values update set delete create table drop alter index join left right inner
  outer on group by order having limit offset as distinct union all null is in like between case when then else end
  primary key foreign references default begin commit rollback
`);
const DATA = words(`true false null yes no on off`);

const FAMILIES: Record<string, Family> = {
  c: { hash: false, slash: true, dash: false, keywords: C_LIKE },
  python: { hash: true, slash: false, dash: false, keywords: PYTHON },
  shell: { hash: true, slash: false, dash: false, keywords: SHELL },
  sql: { hash: false, slash: false, dash: true, keywords: SQL },
  data: { hash: true, slash: false, dash: false, keywords: DATA },
  json: { hash: false, slash: false, dash: false, keywords: DATA },
  plain: { hash: false, slash: true, dash: false, keywords: new Set() },
};

const ALIASES: Record<string, string> = {
  js: "c", jsx: "c", javascript: "c", ts: "c", tsx: "c", typescript: "c", mjs: "c", cjs: "c", java: "c", kotlin: "c", kt: "c",
  go: "c", golang: "c", rust: "c", rs: "c", c: "c", h: "c", cpp: "c", "c++": "c", cs: "c", csharp: "c", swift: "c", scala: "c", php: "c", dart: "c",
  py: "python", python: "python", python3: "python", rb: "python", ruby: "python",
  sh: "shell", bash: "shell", zsh: "shell", shell: "shell", console: "shell", fish: "shell", dockerfile: "shell", docker: "shell", makefile: "shell", make: "shell",
  sql: "sql", psql: "sql", postgres: "sql", mysql: "sql", sqlite: "sql",
  yaml: "data", yml: "data", toml: "data", ini: "data", conf: "data", hcl: "data", tf: "data", terraform: "data",
  json: "json", jsonc: "c", json5: "c",
};

export function familyOf(lang: string | undefined): Family {
  const key = ALIASES[(lang ?? "").toLowerCase().trim()];
  return FAMILIES[key ?? "plain"]!;
}

/** Past this, a block is left plain: highlighting would cost more than it gives. */
export const HIGHLIGHT_MAX = 40_000;

export function tokenize(code: string, lang?: string): Token[] {
  if (code.length > HIGHLIGHT_MAX) return [{ kind: "plain", text: code }];
  const f = familyOf(lang);
  const out: Token[] = [];
  const push = (kind: TokenKind, text: string) => {
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.text += text;
    else out.push({ kind, text });
  };
  let i = 0;
  const n = code.length;
  while (i < n) {
    const c = code[i]!;
    const next = code[i + 1];
    // Comments
    if ((f.slash && c === "/" && next === "/") || (f.hash && c === "#" && (i === 0 || /\s/.test(code[i - 1]!))) || (f.dash && c === "-" && next === "-")) {
      const end = code.indexOf("\n", i);
      const j = end < 0 ? n : end;
      push("com", code.slice(i, j));
      i = j;
      continue;
    }
    if (f.slash && c === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      const j = end < 0 ? n : end + 2;
      push("com", code.slice(i, j));
      i = j;
      continue;
    }
    // Strings: to the closing quote on the same line (backticks may span lines), with escapes.
    if (c === '"' || c === "'" || c === "`") {
      if (c === "'" && f === FAMILIES.plain) {
        push("plain", c); // an apostrophe in prose
        i++;
        continue;
      }
      let j = i + 1;
      while (j < n && code[j] !== c && (c === "`" || code[j] !== "\n")) j += code[j] === "\\" ? 2 : 1;
      j = Math.min(n, j + 1);
      push("str", code.slice(i, j));
      i = j;
      continue;
    }
    // Numbers (not inside a word)
    if (/[0-9]/.test(c) && (i === 0 || !/[\w$]/.test(code[i - 1]!))) {
      const m = /^(0x[0-9a-f_]+|\d[\d_]*(\.\d+)?(e[+-]?\d+)?)/i.exec(code.slice(i, i + 40))!;
      push("num", m[0]);
      i += m[0].length;
      continue;
    }
    // Words
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w$]/.test(code[j]!)) j++;
      const w = code.slice(i, j);
      const kw = f.keywords.has(w) || (f === FAMILIES.sql && f.keywords.has(w.toLowerCase()));
      push(kw ? "kw" : "plain", w);
      i = j;
      continue;
    }
    push("plain", c);
    i++;
  }
  return out;
}
