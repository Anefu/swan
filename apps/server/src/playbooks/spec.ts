// The compact type form playbooks use for inputs, state and agent output: "string", "number = 3",
// "string[] = []", "boolean?", "close|fix|nothing" (one of these words), or a nested object of such
// specs. Chosen over zod / JSON Schema (decision 5 in docs/design/playbooks.md): a playbook's meta is
// a plain literal, read before any code runs, and these specs fit on one line each.

import { z } from "zod";

const BASE = ["string", "number", "integer", "boolean", "any", "object"] as const;
type Base = (typeof BASE)[number];

export type Spec = string | { [k: string]: Spec };

export interface Field {
  base: Base | "enum";
  values?: string[]; // enum
  array: boolean;
  optional: boolean;
  default?: unknown;
  hasDefault: boolean;
  fields?: Record<string, Field>; // nested object spec
  text: string; // as written, for the UI
}

export class SpecError extends Error {}

/** A default as written after "=": quoted or bare text, a number, true/false, [] / {} or JSON. */
function parseDefault(raw: string, f: Omit<Field, "default" | "hasDefault" | "text">): unknown {
  const t = raw.trim();
  if (/^'.*'$/s.test(t)) return t.slice(1, -1);
  if (/^".*"$/s.test(t)) return JSON.parse(t) as unknown;
  if (f.base === "string" && !f.array) return t;
  if (f.base === "enum" && !f.array) return t;
  for (const text of [t, t.includes('"') ? null : t.replace(/'/g, '"')]) {
    if (text === null) continue;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // next
    }
  }
  throw new SpecError(`default ${JSON.stringify(t)} isn't a ${f.base}${f.array ? "[]" : ""}: write it as JSON`);
}

export function parseField(spec: Spec, at = "value"): Field {
  if (typeof spec === "object" && spec !== null) {
    const fields = Object.fromEntries(Object.entries(spec).map(([k, v]) => [k, parseField(v, `${at}.${k}`)]));
    return { base: "object", array: false, optional: false, hasDefault: false, fields, text: "object" };
  }
  if (typeof spec !== "string") throw new SpecError(`${at}: expected a type such as "string" or "number = 0"`);
  const eq = spec.indexOf("=");
  let type = (eq >= 0 ? spec.slice(0, eq) : spec).trim();
  const optional = type.endsWith("?");
  if (optional) type = type.slice(0, -1).trim();
  const array = type.endsWith("[]");
  if (array) type = type.slice(0, -2).trim();
  let f: Omit<Field, "default" | "hasDefault" | "text">;
  if ((BASE as readonly string[]).includes(type)) f = { base: type as Base, array, optional };
  else if (/^[A-Za-z0-9_-]+(\|[A-Za-z0-9_-]+)+$/.test(type)) {
    const values = type.split("|");
    if (values.some((v) => (BASE as readonly string[]).includes(v))) throw new SpecError(`${at}: "${type}" mixes types and words; unions of types aren't supported`);
    f = { base: "enum", values, array, optional };
  } else throw new SpecError(`${at}: unknown type "${type}" (use string, number, integer, boolean, object, any, a[] or one|of|these)`);
  const field: Field = { ...f, hasDefault: false, text: spec.trim() };
  if (eq >= 0) {
    try {
      field.default = parseDefault(spec.slice(eq + 1), f);
    } catch (e) {
      throw new SpecError(`${at}: ${(e as Error).message}`);
    }
    field.hasDefault = true;
    const r = zodFor(field).safeParse(field.default);
    if (!r.success) throw new SpecError(`${at}: the default doesn't match the type (${r.error.issues[0]?.message})`);
  }
  return field;
}

function baseZod(f: Field): z.ZodType {
  switch (f.base) {
    case "string":
      return z.string();
    case "number":
      return z.number();
    case "integer":
      return z.number().int();
    case "boolean":
      return z.boolean();
    case "any":
      return z.unknown();
    case "enum":
      return z.enum(f.values as [string, ...string[]]);
    case "object":
      return f.fields ? z.strictObject(Object.fromEntries(Object.entries(f.fields).map(([k, v]) => [k, zodFor(v)]))) : z.record(z.string(), z.unknown());
  }
}

/** A zod schema for a field; optional fields may be missing or null. */
export function zodFor(f: Field): z.ZodType {
  const one = baseZod(f);
  const t = f.array ? z.array(one) : one;
  return f.optional ? t.nullable().optional() : t;
}

/** A record of named fields (inputs, state, output): extra keys are rejected. */
export function zodRecord(fields: Record<string, Field>): z.ZodType<Record<string, unknown>> {
  return z.strictObject(Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, f.hasDefault ? zodFor({ ...f, optional: true }) : zodFor(f)]))) as unknown as z.ZodType<Record<string, unknown>>;
}

export function parseFields(spec: Record<string, Spec> | undefined, at: string): Record<string, Field> {
  return Object.fromEntries(Object.entries(spec ?? {}).map(([k, v]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new SpecError(`${at}.${k}: names are letters, digits and _`);
    return [k, parseField(v, `${at}.${k}`)];
  }));
}

/** Values with defaults filled in, checked against the fields. Throws with the path to the bad field. */
export function withDefaults(fields: Record<string, Field>, given: Record<string, unknown>, what: string): Record<string, unknown> {
  const out: Record<string, unknown> = { ...given };
  for (const [k, f] of Object.entries(fields)) {
    if (out[k] === undefined && f.hasDefault) out[k] = structuredClone(f.default);
  }
  const missing = Object.entries(fields).filter(([k, f]) => out[k] === undefined && !f.optional).map(([k]) => k);
  if (missing.length) throw new SpecError(`${what}: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} required`);
  const r = zodRecord(fields).safeParse(out);
  if (!r.success) throw new SpecError(`${what}: ${r.error.issues.map((i) => `${i.path.join(".") || "(top)"}: ${i.message}`).join("; ")}`);
  return out;
}

/** JSON Schema for the agent's result tool. */
export function jsonSchemaFor(fields: Record<string, Field>): Record<string, unknown> {
  const { $schema: _s, ...rest } = z.toJSONSchema(zodRecord(fields)) as Record<string, unknown>;
  return rest;
}

// ---------- durations ----------

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 };

/** "30s", "25m", "2h", "60d", "1w", "1h30m", or milliseconds as a number. */
export function durationMs(v: unknown, at = "duration"): number {
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  if (typeof v !== "string") throw new SpecError(`${at}: expected a duration such as "30s", "2h" or "60d"`);
  const parts = [...v.trim().matchAll(/(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)/g)];
  if (!parts.length || parts.map((p) => p[0]).join("").replace(/\s/g, "") !== v.trim().replace(/\s/g, "")) throw new SpecError(`${at}: "${v}" isn't a duration such as "30s", "2h" or "60d"`);
  return parts.reduce((n, p) => n + Number(p[1]) * UNITS[p[2]!]!, 0);
}

export function showDuration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  if (ms < 86_400_000) return `${Math.round(ms / 360_000) / 10}h`.replace(".0h", "h");
  return `${Math.round(ms / 8_640_000) / 10}d`.replace(".0d", "d");
}
