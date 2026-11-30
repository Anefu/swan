import type { CredentialRule, PermissionMode, PersonaConfigView, RuleApi } from "@ph/shared";
import { RULE_PRESETS } from "./status";

/** Tool permissions as the persona file keeps them. */
export type Permissions = PersonaConfigView["permissions"];
export type RuleLists = { allow?: string[]; ask?: string[]; deny?: string[] };

export const MODES: PermissionMode[] = ["allow", "ask", "deny"];
export const MODE_LABEL: Record<PermissionMode, string> = { allow: "Allow", ask: "Ask", deny: "Deny" };

/** One row per rule, in the file's order: allow, then ask, then deny. */
export interface RuleRow {
  pattern: string;
  mode: PermissionMode;
}

export function toRows(lists: RuleLists): RuleRow[] {
  return MODES.flatMap((mode) => (lists[mode] ?? []).map((pattern) => ({ pattern, mode })));
}

/** The lists back from rows; the inverse of toRows. */
export function fromRows(rows: RuleRow[]): Required<RuleLists> {
  const out = { allow: [] as string[], ask: [] as string[], deny: [] as string[] };
  for (const r of rows) out[r.mode].push(r.pattern);
  return out;
}

/** Add a rule (trimmed); one already in that list is not added twice. A rule in another list moves. */
export function addRule<T extends RuleLists>(lists: T, pattern: string, mode: PermissionMode): T {
  const p = pattern.trim();
  if (!p) return lists;
  const next = { ...lists };
  for (const m of MODES) if (next[m]?.includes(p) && m !== mode) next[m] = next[m]!.filter((x) => x !== p);
  const cur = next[mode] ?? [];
  next[mode] = cur.includes(p) ? cur : [...cur, p];
  return next;
}

export function removeRule<T extends RuleLists>(lists: T, pattern: string, mode: PermissionMode): T {
  return { ...lists, [mode]: (lists[mode] ?? []).filter((x) => x !== pattern) };
}

/** Move a rule to another list, keeping its place among that list's rules by appending it. */
export function setRuleMode<T extends RuleLists>(lists: T, pattern: string, from: PermissionMode, to: PermissionMode): T {
  if (from === to) return lists;
  return addRule(removeRule(lists, pattern, from), pattern, to);
}

// ---------- suggestions ----------

// Programs whose first argument is a subcommand (as on the server): "git status *", not "git *".
const SUBCOMMANDS = new Set([
  ...["git", "npm", "pnpm", "yarn", "cargo", "go", "kubectl", "helm", "docker", "podman", "terraform"],
  ...["aws", "gh", "gcloud", "az", "pip", "pip3", "uv", "poetry", "brew", "apt", "apt-get", "dotnet", "mvn", "gradle"],
]);

/** "git status --short" -> "git status"; "ls -la" -> "ls". Null for a line with no plain first word. */
export function commandPrefix(command: string): string | null {
  const words = command.trim().split(/\s+/).filter(Boolean);
  const first = words[0];
  if (!first || !/^[\w./-]+$/.test(first)) return null;
  const second = words[1];
  if (SUBCOMMANDS.has(first) && second && /^[a-z][\w-]*$/.test(second)) return `${first} ${second}`;
  return first;
}

export interface Suggestion {
  pattern: string;
  hint: string;
}

/**
 * What to offer under "Add a rule" for the text typed so far: matching tool names, an MCP server's
 * tools, recent command prefixes, and for a command the pattern "with any arguments" or "exactly".
 */
export function suggestRules(
  typed: string,
  ctx: { tools: string[]; mcpServers: string[]; recent: string[]; existing: string[] },
  limit = 6,
): Suggestion[] {
  const t = typed.trim();
  const out: Suggestion[] = [];
  const seen = new Set(ctx.existing);
  const push = (pattern: string, hint: string) => {
    if (seen.has(pattern) || out.length >= limit) return;
    seen.add(pattern);
    out.push({ pattern, hint });
  };
  const low = t.toLowerCase();
  const tools = new Set(ctx.tools);
  // Commands typed in full first: the card's "with any arguments" or "exactly".
  if (t && /\s/.test(t) && !t.endsWith("*")) {
    push(`${t} *`, "with any arguments");
    push(t, "exactly");
  }
  for (const name of ctx.tools) if (!t || name.toLowerCase().startsWith(low)) push(name, "tool");
  for (const s of ctx.mcpServers) {
    const p = `mcp__${s}__*`;
    if (!t || p.startsWith(low) || s.toLowerCase().startsWith(low)) push(p, `every ${s} tool`);
  }
  const counts = new Map<string, number>();
  for (const c of ctx.recent) {
    const p = commandPrefix(c);
    if (p && !tools.has(p)) counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  for (const [p, n] of [...counts].sort((a, b) => b[1] - a[1]))
    if (!t || p.toLowerCase().startsWith(low)) push(`${p} *`, n === 1 ? "used once recently" : `used ${n} times recently`);
  if (t && !t.endsWith("*") && !/\s/.test(t) && !tools.has(t)) push(`${t} *`, "with any arguments");
  if (t && !seen.has(t)) push(t, "exactly");
  return out;
}

// ---------- credential presets ----------

export const CUSTOM_PRESET = "Custom";

const same = (a: string[] | undefined, b: string[]) => {
  const x = [...(a ?? [])].sort();
  const y = [...b].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

/** The preset a credential rule matches exactly, or "Custom". */
export function presetOf(rule: Pick<CredentialRule, "api" | "allow" | "ask" | "deny">): string {
  const presets = RULE_PRESETS[rule.api as RuleApi] ?? {};
  for (const [name, p] of Object.entries(presets)) if (same(rule.allow, p.allow) && same(rule.ask, p.ask) && same(rule.deny, p.deny)) return name;
  return CUSTOM_PRESET;
}
