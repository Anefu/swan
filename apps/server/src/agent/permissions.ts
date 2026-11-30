import type { PermissionMode } from "@ph/shared";
import type { PersonaConfig } from "../personas.js";
import { wildcardMatch } from "../util.js";
import type { ToolDef } from "./tools.js";

// What Swan cannot check in a command line, anywhere: substitution ($, `), escapes and line breaks.
const UNCHECKABLE_ANYWHERE = /[$`\\\n\r]/;
// ...and outside quotes: grouping and redirection to files.
const UNCHECKABLE_UNQUOTED = new Set(["(", ")", "{", "}", "<", ">"]);

/**
 * The simple commands in a shell command line, split at unquoted `&&`, `||`, `;`, `|` and `&`.
 * Null when Swan cannot check the line: substitution, escapes, line breaks, grouping, redirection
 * (except the harmless `2>&1`) or unbalanced quotes. Allow rules never match such a line.
 */
export function splitCommand(command: string): string[] | null {
  if (UNCHECKABLE_ANYWHERE.test(command)) return null;
  const line = command.replace(/(^|\s)2>&1(?=$|[\s;&|])/g, "$1"); // stderr into stdout writes no file
  const parts: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === quote) quote = null;
      cur += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      cur += c;
    } else if (UNCHECKABLE_UNQUOTED.has(c)) {
      return null;
    } else if (c === ";" || c === "|" || c === "&") {
      if ((c === "&" || c === "|") && line[i + 1] === c) i++; // && and ||
      parts.push(cur);
      cur = "";
    } else cur += c;
  }
  if (quote) return null;
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

// Programs whose arguments can make them run any other command (shells, interpreters, wrappers and
// a few with exec options): an approval card never offers "with any arguments" for them. Best
// effort; the sandbox, not this list, is the boundary.
const RUNS_ANYTHING = new Set([
  ...["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "env", "sudo", "su", "doas", "xargs", "exec", "eval", "source", "command"],
  ...["nohup", "timeout", "nice", "ionice", "time", "watch", "stdbuf", "setsid", "chroot", "unbuffer", "ssh", "scp", "rsync"],
  ...["python", "python2", "python3", "node", "nodejs", "deno", "bun", "ruby", "perl", "php", "lua", "Rscript", "osascript"],
  ...["npx", "pnpx", "bunx", "uvx", "pipx", "find", "awk", "gawk", "sed", "tar", "make"],
]);
// Programs whose first argument is a subcommand: the pattern keeps it ("git status *", not "git *").
const SUBCOMMANDS = new Set([
  ...["git", "npm", "pnpm", "yarn", "cargo", "go", "kubectl", "helm", "docker", "podman", "terraform"],
  ...["aws", "gh", "gcloud", "az", "pip", "pip3", "uv", "poetry", "brew", "apt", "apt-get", "dotnet", "mvn", "gradle"],
]);

// Programs that run the command after them (and their own options): deny and ask rules look past them.
const WRAPPERS = new Set([
  ...["sudo", "doas", "env", "command", "builtin", "exec", "eval", "time", "nohup", "nice", "ionice", "timeout", "stdbuf", "setsid", "xargs", "watch", "unbuffer"],
  ...["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh"],
]);
// Shell words that come before a command: `if git push; then`, `! git push`.
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}"]);

/**
 * Every command a line could run, for deny and ask rules: generous where splitCommand is strict, so
 * a rule can't be stepped around. Splits at separators, line breaks, subshells and substitutions
 * even inside quotes; drops quotes and escapes; looks past wrappers (`sudo`, `env`, `bash -c`,
 * `xargs`, `VAR=1 …`), keywords and paths (`/usr/bin/git`); and adds the command without its
 * leading options (`git -C repo push` is also `git push`). Over-matching only makes a deny or ask
 * rule apply more often.
 */
export function commandSegments(command: string): string[] {
  const out = new Set<string>();
  for (const raw of command.replace(/['"\\]/g, "").split(/\$\(|[;\n\r&|(){}`]/)) {
    let words = raw.trim().split(/\s+/).filter(Boolean);
    for (;;) {
      const w = words[0];
      if (w === undefined) break;
      if (KEYWORDS.has(w) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) words = words.slice(1);
      else if (WRAPPERS.has(w.replace(/^.*\//, ""))) {
        words = words.slice(1);
        // The wrapper's own options, assignments (env) and numbers (timeout 10, nice -n 5).
        while (words[0] !== undefined && (/^-/.test(words[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]) || /^\d+(\.\d+)?[smhd]?$/.test(words[0]))) words = words.slice(1);
      } else break;
    }
    if (!words.length) continue;
    words[0] = words[0]!.replace(/^.*\//, "") || words[0]!;
    out.add(words.join(" "));
    // Leading options dropped, alone and with the value after each.
    let i = 1;
    const flagsOnly: string[] = [];
    const withValues: string[] = [];
    while (i < words.length && words[i]!.startsWith("-")) {
      flagsOnly.push(words[i]!);
      withValues.push(words[i]!);
      if (!words[i]!.includes("=") && i + 1 < words.length && !words[i + 1]!.startsWith("-")) withValues.push(words[++i]!);
      i++;
    }
    if (flagsOnly.length) {
      out.add([words[0], ...words.slice(1).filter((w, k) => !(k < flagsOnly.length && w === flagsOnly[k]))].join(" "));
      out.add([words[0], ...words.slice(1 + withValues.length)].join(" "));
    }
  }
  return [...out];
}

/** The prefix an approval card can allow with any arguments ("ls", "npm test"), or null. */
export function commandPrefix(part: string): string | null {
  const [program, sub] = part.trim().split(/\s+/);
  if (!program || !/^[A-Za-z0-9_][A-Za-z0-9._+-]*$/.test(program) || RUNS_ANYTHING.has(program)) return null;
  if (!SUBCOMMANDS.has(program)) return program;
  return sub && /^[a-z][a-z0-9:-]*$/.test(sub) ? `${program} ${sub}` : null; // never "git *"
}

export interface Evaluation {
  mode: PermissionMode;
  rule: string;
  uncovered?: string[]; // parts of a command line no allow rule covers
  prefixes?: string[]; // "npm test": allowing "npm test *" would cover them
}

export interface Rule {
  raw: string;
  name: string;
  arg?: string;
  exact?: boolean; // matches the whole argument as written, no wildcards
}

const EXACT = "=";

export function parseRule(raw: string): Rule {
  const m = /^([^()]+)\((.*)\)$/s.exec(raw.trim());
  if (m) {
    const arg = m[2]!;
    return arg.startsWith(EXACT) ? { raw, name: m[1]!.trim(), arg: arg.slice(EXACT.length), exact: true } : { raw, name: m[1]!.trim(), arg };
  }
  // Tool names have no spaces: "cd *" or "npm test*" is a command pattern, as bash(cd *).
  if (/\s/.test(raw.trim())) return { raw, name: "bash", arg: raw.trim() };
  return { raw, name: raw.trim() };
}

/**
 * Rules: deny > ask > allow > default, the same order as credential rules. What the user allowed
 * for this conversation (sessionAllow) answers an ask rule. A rule is a tool-name glob (`mcp__github__*`),
 * `tool(argGlob)` matched against the tool's primary argument, e.g. `bash(git status*)`, or a
 * command pattern on its own (`cd *`). A command line that joins several commands is allowed only
 * when every part matches an allow rule, and denied (or asked) when any command it could run matches
 * a deny (or ask) rule, however it's wrapped or written (see commandSegments). Allow rules never
 * match a line Swan cannot split safely (see splitCommand).
 */
export class PermissionPolicy {
  private deny: Rule[];
  private allow: Rule[];
  private session: Rule[];
  private ask: Rule[];

  constructor(
    private cfg: PersonaConfig["permissions"],
    sessionAllow: string[],
  ) {
    this.deny = cfg.deny.map(parseRule);
    this.allow = cfg.allow.map(parseRule);
    this.session = sessionAllow.map(parseRule);
    this.ask = cfg.ask.map(parseRule);
  }

  /** A rule with an argument against one value (the whole argument, or one part of a command). */
  private static argMatches(rule: Rule, value: string): boolean {
    return rule.exact ? value === rule.arg : wildcardMatch(value, rule.arg!);
  }

  /** deny and ask: the whole argument or, for a command line, any part of it. */
  private hits(rule: Rule, tool: ToolDef, arg: string | undefined, parts: string[] | null): boolean {
    if (!wildcardMatch(tool.name, rule.name)) return false;
    if (rule.arg === undefined) return true;
    if (arg === undefined) return false;
    return PermissionPolicy.argMatches(rule, arg) || (!!parts && parts.some((p) => PermissionPolicy.argMatches(rule, p)));
  }

  /** hits() for a command line: also every command it could run (commandSegments). */
  private hitsCommand(rule: Rule, tool: ToolDef, arg: string | undefined, parts: string[] | null, segments: string[]): boolean {
    if (this.hits(rule, tool, arg, parts)) return true;
    return rule.arg !== undefined && !rule.exact && wildcardMatch(tool.name, rule.name) && segments.some((p) => PermissionPolicy.argMatches(rule, p));
  }

  /** allow: rules covering the call, or null. A command line needs a rule for every part. */
  private static allowedBy(rules: Rule[], tool: ToolDef, arg: string | undefined, parts: string[] | null): Rule[] | null {
    const named = rules.filter((r) => wildcardMatch(tool.name, r.name));
    const whole = named.find((r) => r.arg === undefined);
    if (whole) return [whole];
    if (arg === undefined) return null;
    if (tool.name !== "bash") {
      const r = named.find((x) => PermissionPolicy.argMatches(x, arg));
      return r ? [r] : null;
    }
    const exact = named.find((r) => r.exact && r.arg === arg); // "for this conversation" on a line Swan cannot split
    if (exact) return [exact];
    if (!parts?.length) return null;
    const used: Rule[] = [];
    for (const p of parts) {
      const r = named.find((x) => !x.exact && PermissionPolicy.argMatches(x, p));
      if (!r) return null;
      if (!used.includes(r)) used.push(r);
    }
    return used;
  }

  evaluate(tool: ToolDef, input: Record<string, unknown> | null): Evaluation {
    const arg = input ? tool.primaryArg?.(input) : undefined;
    const parts = tool.name === "bash" && arg !== undefined ? splitCommand(arg) : null;
    const segments = tool.name === "bash" && arg !== undefined ? commandSegments(arg) : [];
    for (const r of this.deny) if (this.hitsCommand(r, tool, arg, parts, segments)) return { mode: "deny", rule: `deny: ${r.raw}` };
    const ask = this.ask.find((r) => this.hitsCommand(r, tool, arg, parts, segments));
    if (ask) {
      const answered = PermissionPolicy.allowedBy(this.session, tool, arg, parts);
      if (answered) return { mode: "allow", rule: `allowed for this conversation: ${answered.map((r) => r.raw).join(", ")}` };
      return { mode: "ask", rule: `ask: ${ask.raw}`, ...this.commandHelp(parts) };
    }
    const allowed = PermissionPolicy.allowedBy([...this.allow, ...this.session], tool, arg, parts);
    if (allowed) return { mode: "allow", rule: `allow: ${allowed.map((r) => r.raw).join(", ")}` };
    return { mode: this.cfg.default, rule: `default: ${this.cfg.default}`, ...(this.cfg.default === "ask" ? this.commandHelp(parts) : {}) };
  }

  /**
   * For an approval card on a command line: the parts no allow rule covers (when there are several
   * parts), and the prefixes that would cover them with any arguments, offered only when every
   * uncovered part has one.
   */
  private commandHelp(parts: string[] | null): Pick<Evaluation, "uncovered" | "prefixes"> {
    if (!parts?.length) return {};
    const rules = [...this.allow, ...this.session].filter((r) => r.arg !== undefined && !r.exact && wildcardMatch("bash", r.name));
    const uncovered = parts.filter((p) => !rules.some((r) => PermissionPolicy.argMatches(r, p)));
    const prefixes = uncovered.map(commandPrefix);
    return {
      ...(parts.length > 1 && uncovered.length ? { uncovered } : {}),
      ...(uncovered.length && prefixes.every((p) => p !== null) ? { prefixes: [...new Set(prefixes as string[])] } : {}),
    };
  }

  /** The rules for prefixes: the prefix with any arguments, and on its own ("ls *" does not match "ls"). */
  static prefixRules(prefixes: string[]): string[] {
    return prefixes.flatMap((p) => [`${p} *`, `bash(${p})`]);
  }

  /** Static view for the tools panel (no input available). */
  describe(tool: ToolDef): PermissionMode {
    for (const r of this.deny) if (r.arg === undefined && wildcardMatch(tool.name, r.name)) return "deny";
    // An arg-scoped ask rule means "sometimes asks": show it as ask.
    for (const r of this.ask) if (wildcardMatch(tool.name, r.name)) return "ask";
    for (const r of this.allow) if (r.arg === undefined && wildcardMatch(tool.name, r.name)) return "allow";
    return this.cfg.default;
  }

  /**
   * The rules "Allow … for this conversation" adds: for a command line, one per part (without `*`, which
   * would make it a pattern), so the same commands run again without asking; a line Swan cannot
   * split is allowed again only exactly as written.
   */
  static alwaysAllowRules(tool: ToolDef, input: Record<string, unknown>): string[] {
    if (tool.name !== "bash") return [tool.name];
    const cmd = tool.primaryArg?.(input) ?? "";
    const parts = splitCommand(cmd);
    if (!parts) return [`bash(${EXACT}${cmd})`];
    return [...new Set(parts.map((p) => `bash(${p.replace(/\*/g, "")})`))];
  }
}

/** A call an allow rule was written for: its tool name and argument without wildcards. */
function sampleCall(raw: string): { tool: ToolDef; input: Record<string, unknown> } | null {
  const r = parseRule(raw);
  const name = r.name.replace(/\*/g, "x");
  const arg = r.arg === undefined ? undefined : r.exact ? r.arg : r.arg.replace(/\s*\*\s*$/, "").replace(/\*/g, "x").trim();
  if (r.arg !== undefined && !arg) return null;
  const tool = { name, primaryArg: () => arg } as unknown as ToolDef;
  return { tool, input: {} };
}

/**
 * Kept allow rules that still ask, because an ask rule matches them too (ask beats allow). For each,
 * how to narrow that ask rule without allowing anything else: remove it, and move the allow rules it
 * also overrode to ask so they keep asking. When anything not listed is allowed, removing it would
 * allow more, so no narrowing is offered.
 */
export function shadowedRules(cfg: PersonaConfig["permissions"], kept: string[]): import("@ph/shared").ShadowedRule[] {
  const out: import("@ph/shared").ShadowedRule[] = [];
  const policy = new PermissionPolicy(cfg, []);
  for (const rule of kept) {
    if (rule.startsWith("net:") || rule.startsWith("cred:")) continue;
    const call = sampleCall(rule);
    if (!call) continue;
    const ev = policy.evaluate(call.tool, call.input);
    if (ev.mode !== "ask" || !ev.rule.startsWith("ask: ")) continue;
    const ask = ev.rule.slice(5);
    if (cfg.default === "allow") {
      out.push({ rule, ask, narrow: null });
      continue;
    }
    const only = new PermissionPolicy({ ...cfg, deny: [], allow: [], ask: [ask] }, []);
    const moveToAsk = cfg.allow.filter((a) => a !== rule && !kept.includes(a)).filter((a) => {
      const c = sampleCall(a);
      return !c || only.evaluate(c.tool, c.input).mode === "ask";
    });
    out.push({ rule, ask, narrow: { removeAsk: ask, moveToAsk, defaultMode: cfg.default } });
  }
  return out;
}
