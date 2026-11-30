import type { PersonaConfigView } from "@ph/shared";
import { RULE_APIS } from "./status";

/**
 * Things allowed "for this conversation", one row each, as the settings card lists them. A command
 * allowed with any arguments is two rules on the server ("npm test *" and "bash(npm test)"); it is
 * one row here, and Keep or remove act on both.
 */
export interface AllowanceRow {
  key: string;
  kind: "host" | "command" | "tool" | "credential";
  /** "Host", "Command", "Tool", or the connection's name for a credential use. */
  label: string;
  text: string;
  rules: string[];
}

const CRED = "cred:";

export function allowanceRows(allowances: string[]): AllowanceRow[] {
  const rows: AllowanceRow[] = [];
  const set = new Set(allowances);
  for (const rule of allowances) {
    if (rule.startsWith("net:")) {
      rows.push({ key: rule, kind: "host", label: "Host", text: rule.slice(4), rules: [rule] });
      continue;
    }
    if (rule.startsWith(CRED)) {
      const c = parseCredential(rule);
      if (c) rows.push({ key: rule, kind: "credential", label: c.connection, text: `${c.credential}: ${c.pattern}`, rules: [rule] });
      else rows.push({ key: rule, kind: "credential", label: "Credential", text: rule.slice(CRED.length), rules: [rule] });
      continue;
    }
    const bash = /^bash\((.*)\)$/s.exec(rule);
    if (bash) {
      const inner = bash[1]!;
      if (set.has(`${inner} *`)) continue; // shown with its "… *" twin
      rows.push({ key: rule, kind: "command", label: "Command", text: inner.replace(/^=/, ""), rules: [rule] });
      continue;
    }
    if (/\s/.test(rule)) {
      const twin = rule.endsWith(" *") ? `bash(${rule.slice(0, -2)})` : null;
      rows.push({ key: rule, kind: "command", label: "Command", text: rule, rules: twin && set.has(twin) ? [rule, twin] : [rule] });
      continue;
    }
    rows.push({ key: rule, kind: "tool", label: "Tool", text: rule, rules: [rule] });
  }
  return rows;
}

/** "cred:stub/eks kubernetes:patch deployments" -> connection stub, credential eks, api, pattern. */
export function parseCredential(rule: string): { connection: string; credential: string; api: string; pattern: string } | null {
  if (!rule.startsWith(CRED)) return null;
  const rest = rule.slice(CRED.length);
  const sp = rest.indexOf(" ");
  const slash = rest.indexOf("/");
  if (sp < 0 || slash < 0 || slash > sp) return null;
  const key = rest.slice(sp + 1);
  const colon = key.indexOf(":");
  const api = key.slice(0, colon);
  if (colon < 0 || !(RULE_APIS as string[]).includes(api)) return null;
  return { connection: rest.slice(0, slash), credential: rest.slice(slash + 1, sp), api, pattern: key.slice(colon + 1) };
}

const glob = (g: string, name: string) =>
  new RegExp(`^${g.replace(/[.+^${}()|[\]\\-]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`).test(name);

/**
 * The persona with these temporary rules saved to it: a host joins the public hosts; a tool or
 * command becomes an allow rule (and leaves the ask list if it was there word for word, since ask
 * wins); a credential use moves its pattern from ask to allow in the rules that asked, as "Always
 * allow" on its card does.
 */
export function keepAllowances(view: PersonaConfigView, rules: string[]): PersonaConfigView {
  const x: PersonaConfigView = structuredClone(view);
  for (const rule of rules) {
    if (rule.startsWith("net:")) {
      const host = rule.slice(4);
      if (!x.networkAllow.includes(host)) x.networkAllow.push(host);
      continue;
    }
    if (rule.startsWith(CRED)) {
      const c = parseCredential(rule);
      const pc = c && x.connections[c.connection];
      if (!c || !pc) continue;
      let moved = false;
      pc.rules = pc.rules.map((r) => {
        if (r.api !== c.api || !glob(r.credential, c.credential) || !(r.ask ?? []).includes(c.pattern)) return r;
        moved = true;
        const allow = r.allow ?? [];
        return { ...r, ask: (r.ask ?? []).filter((p) => p !== c.pattern), allow: allow.includes(c.pattern) ? allow : [...allow, c.pattern] };
      });
      if (!moved) pc.rules.push({ credential: c.credential, api: c.api as never, allow: [c.pattern], ask: [], deny: [] });
      continue;
    }
    x.permissions.ask = x.permissions.ask.filter((r) => r !== rule);
    if (!x.permissions.allow.includes(rule)) x.permissions.allow.push(rule);
  }
  return x;
}
