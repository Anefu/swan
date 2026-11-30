// Tool permissions used to apply deny → allow → ask; they now apply deny → ask → allow, like
// credential rules. A call that an allow rule and an ask rule both match used to run; now it asks.
// Once, Swan lists the ask rules that now win so the user can check them.
import fs from "node:fs/promises";
import type { RuleOrderNote } from "@ph/shared";
import type { PersonaConfig } from "../personas.js";
import { paths } from "../settings.js";
import { errMsg, writeFileAtomic, wildcardMatch } from "../util.js";
import { parseRule, type Rule } from "./permissions.js";

const literal = (glob: string) => glob.split("*")[0]!;
const overlap = (a: string, b: string) => wildcardMatch(a, b) || wildcardMatch(b, a) || literal(a).startsWith(literal(b)) || literal(b).startsWith(literal(a));

/** Could some call match both rules? Generous: it only decides what the note lists. */
function bothMatch(ask: Rule, allow: Rule): boolean {
  if (!overlap(ask.name, allow.name)) return false;
  if (ask.arg === undefined || allow.arg === undefined) return true;
  return overlap(ask.arg, allow.arg);
}

/** "ask rule" → the allow rules it now takes calls from. */
export function changedRules(perm: PersonaConfig["permissions"]): { ask: string; allow: string[] }[] {
  const allow = perm.allow.map(parseRule);
  return perm.ask.flatMap((raw) => {
    const ask = parseRule(raw);
    const over = allow.filter((a) => bothMatch(ask, a)).map((a) => a.raw);
    return over.length ? [{ ask: raw, allow: over }] : [];
  });
}

/**
 * The note, written on the first call after the change from the personas as they are then. Null
 * once dismissed, or when nothing changed.
 */
export async function ruleOrderNote(personas: { id: string; name: string; permissions: PersonaConfig["permissions"] }[]): Promise<RuleOrderNote | null> {
  try {
    const saved = JSON.parse(await fs.readFile(paths.ruleOrderNote, "utf8")) as { note: RuleOrderNote | null };
    return saved.note;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`could not read ${paths.ruleOrderNote}: ${errMsg(e)}`);
  }
  const changed = personas.flatMap((p) => {
    const rules = changedRules(p.permissions);
    return rules.length ? [{ personaId: p.id, name: p.name, rules }] : [];
  });
  const note = changed.length ? { at: new Date().toISOString(), personas: changed } : null;
  await writeFileAtomic(paths.ruleOrderNote, JSON.stringify({ note }));
  return note;
}

export async function dismissRuleOrderNote() {
  await writeFileAtomic(paths.ruleOrderNote, JSON.stringify({ note: null }));
}
