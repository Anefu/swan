// Reading a playbook file: TypeScript types stripped (Node's own stripper, which keeps line numbers),
// `export const meta = {…}` read as a plain literal in an empty QuickJS context, the rest kept as the
// body that runs later.

import { createHash } from "node:crypto";
import module from "node:module";
import { z } from "zod";
import { quickjs } from "./engine.js";
import { durationMs, parseFields, SpecError, type Field, type Spec } from "./spec.js";

export const PLAYBOOK_NAME = /^[a-z0-9][a-z0-9-]{0,60}$/;

const SpecValue: z.ZodType<Spec> = z.lazy(() => z.union([z.string(), z.record(z.string(), SpecValue)]));
const Duration = z.union([z.string(), z.number()]).refine((v) => {
  try {
    durationMs(v);
    return true;
  } catch {
    return false;
  }
}, 'expected a duration such as "30s", "2h" or "60d"');

const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
const TriggerName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/, "expected lowercase letters, digits and dashes");
/** The persona's schedule and watcher shapes, with `inputs` (templates over the item) instead of a prompt. */
const OnSchedule = z.strictObject({
  name: TriggerName,
  at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "expected a time such as 09:00").optional(),
  days: z.array(z.enum(DAYS)).optional(),
  every: z.string().regex(/^\d+[smhd]$/, "expected an interval such as 5m or 1h").optional(),
  once: z.string().regex(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}$/).optional(),
  inputs: z.record(z.string(), z.unknown()).default({}),
});
const OnWatcher = z.strictObject({
  name: TriggerName,
  every: z.string().regex(/^\d+[smhd]$/, "expected an interval such as 5m or 1h"),
  get: z.string().min(1).optional(),
  run: z.array(z.string().min(1)).min(1).optional(),
  forEach: z.strictObject({ tracker: z.strictObject({ kind: z.string().optional(), status: z.array(z.enum(["in_progress", "waiting", "done", "dropped"])).default(["in_progress", "waiting"]) }) }).optional(),
  items: z.string().default(""),
  id: z.string().default("id"),
  changed: z.string().optional(),
  skip: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  inputs: z.record(z.string(), z.unknown()).default({}),
});

export const STAGE_MAX = 40;
export const AGENT_STAGES = "..."; // in meta.goal.stages: where the agent's own stages go
const REF = /^[A-Za-z0-9_][A-Za-z0-9_./@{}^~-]*$/;

export const MetaSchema = z.strictObject({
  name: z.string().regex(PLAYBOOK_NAME, "expected lowercase letters, digits and dashes"),
  description: z.string().default(""),
  inputs: z.record(z.string(), SpecValue).default({}),
  state: z.record(z.string(), SpecValue).default({}),
  concurrency: z.strictObject({ key: z.string().min(1), ifRunning: z.enum(["queue", "skip", "cancel"]).default("queue") }).optional(),
  limits: z
    .strictObject({
      time: Duration.optional(),
      iterations: z.number().int().positive().optional(),
      turns: z.number().int().positive().optional(),
      usd: z.number().positive().optional(),
      usdPerWeek: z.number().positive().optional(),
      credits: z.number().positive().optional(),
    })
    .default({}),
  whenAway: z.enum(["deny", "proceed"]).default("deny"),
  on: z.array(z.union([OnWatcher, OnSchedule])).default([]),
  goal: z
    .strictObject({
      from: z.string().min(1),
      stages: z.array(z.string().trim().min(1).max(STAGE_MAX)).max(20).default([]),
      repo: z.string().min(1).optional(),
      base: z.string().regex(REF, "expected a branch, tag or commit").optional(),
      branch: z.string().min(1).max(200).optional(),
    })
    .optional(),
  key: z.string().optional(), // the input that names a run in lists ("ticket"); default: the first string input
});
export type Meta = z.infer<typeof MetaSchema>;
export type OnTrigger = Meta["on"][number];
export const isWatcherTrigger = (t: OnTrigger): t is z.infer<typeof OnWatcher> => "get" in t || "run" in t;

export interface Playbook {
  meta: Meta;
  inputs: Record<string, Field>;
  state: Record<string, Field>;
  body: string; // JavaScript, the meta declaration blanked out (line numbers kept)
  hash: string;
  source: string;
}

export class PlaybookError extends Error {}

export const hashSource = (source: string) => createHash("sha256").update(source).digest("hex");

/** TypeScript to JavaScript with the same line and column for everything that stays. */
export function stripTypes(source: string): string {
  const strip = (module as unknown as { stripTypeScriptTypes?: (code: string, o: { mode: "strip" }) => string }).stripTypeScriptTypes;
  if (!strip) throw new PlaybookError("This Node has no TypeScript support (Node 22.13 or later is needed).");
  // Experimental in Node 22-23; the warning says nothing useful to Swan's user.
  const emit = process.emitWarning;
  process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
    if (String(typeof w === "string" ? w : w.message).includes("stripTypeScriptTypes")) return;
    return (emit as (...a: unknown[]) => void).call(process, w, ...rest);
  }) as typeof process.emitWarning;
  try {
    return strip(source, { mode: "strip" });
  } catch (e) {
    throw new PlaybookError(`TypeScript: ${(e as Error).message.split("\n")[0]}`);
  } finally {
    process.emitWarning = emit;
  }
}

/** The index just after the literal that starts at `start` (a `{`), skipping strings and comments. */
function literalEnd(js: string, start: number): number {
  let depth = 0;
  for (let i = start; i < js.length; i++) {
    const c = js[i]!;
    if (c === "/" && js[i + 1] === "/") i = js.indexOf("\n", i) < 0 ? js.length : js.indexOf("\n", i);
    else if (c === "/" && js[i + 1] === "*") i = js.indexOf("*/", i + 2) + 1 || js.length;
    else if (c === '"' || c === "'" || c === "`") {
      for (i++; i < js.length && js[i] !== c; i++) if (js[i] === "\\") i++;
    } else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  throw new PlaybookError("meta: the object literal never closes");
}

const blank = (s: string) => s.replace(/[^\n]/g, " ");

// The body may `return` and `await` at the top level, so it is stripped as a function's body.
const PREFIX = "async function __playbook__() {";
const SUFFIX = "\n}";

/** Parse a playbook file. Throws PlaybookError naming what is wrong. */
export async function parsePlaybook(source: string): Promise<Playbook> {
  const exp = /^export(\s+const\s+meta\b)/m.exec(source);
  if (!exp) throw new PlaybookError("A playbook starts with `export const meta = { name: … }`.");
  const unexported = source.slice(0, exp.index) + "      " + source.slice(exp.index + 6);
  if (/^\s*(import|export)\s/m.test(unexported)) throw new PlaybookError("Playbooks can't import modules or export anything but meta: everything they can call is built in.");
  const stripped = stripTypes(PREFIX + unexported + SUFFIX);
  const js = stripped.slice(PREFIX.length, stripped.length - SUFFIX.length);
  const m = /(^|\n)(\s*const\s+meta\s*=\s*)/.exec(js);
  if (!m) throw new PlaybookError("A playbook starts with `export const meta = { name: … }`.");
  const declStart = m.index + m[1]!.length;
  const litStart = declStart + m[2]!.length;
  if (js[litStart] !== "{") throw new PlaybookError("meta must be a plain object literal");
  const litEnd = literalEnd(js, litStart);
  let end = litEnd;
  while (/[ \t;]/.test(js[end] ?? "")) end++;
  const literal = js.slice(litStart, litEnd);
  const body = js.slice(0, declStart) + blank(js.slice(declStart, end)) + js.slice(end);

  let raw: unknown;
  const qjs = await quickjs();
  const vm = qjs.newContext();
  try {
    const r = vm.evalCode(`JSON.stringify((${literal}))`, "meta.js");
    if (r.error) {
      const err = vm.dump(r.error) as { message?: string };
      r.error.dispose();
      throw new PlaybookError(`meta: ${err?.message ?? "not a plain literal"}`);
    }
    raw = JSON.parse(vm.getString(r.value));
    r.value.dispose();
  } finally {
    vm.dispose();
  }
  const parsed = MetaSchema.safeParse(raw);
  if (!parsed.success) throw new PlaybookError(`meta: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(top)"}: ${i.message}`).join("; ")}`);
  const meta = parsed.data;
  try {
    const inputs = parseFields(meta.inputs, "meta.inputs");
    const state = parseFields(meta.state, "meta.state");
    for (const [k, f] of Object.entries(state)) if (!f.hasDefault && !f.optional) throw new SpecError(`meta.state.${k}: state needs a default (or ?), so a run can start`);
    if (meta.key && !inputs[meta.key]) throw new SpecError(`meta.key: no input "${meta.key}"`);
    if (meta.goal) {
      const g = meta.goal;
      const f = inputs[g.from];
      if (!f) throw new SpecError(`meta.goal.from: no input "${g.from}"`);
      if (f.base !== "string" || f.array) throw new SpecError(`meta.goal.from: "${g.from}" must be a string input`);
      const also = Object.entries(inputs).find(([k, x]) => k !== g.from && !x.hasDefault && !x.optional);
      if (also) throw new SpecError(`meta.inputs.${also[0]}: a goal starts from "${g.from}" alone, so its other inputs need a default (or ?)`);
      if (new Set(g.stages).size !== g.stages.length) throw new SpecError("meta.goal.stages: each stage once");
      if (!g.repo && (g.base || g.branch)) throw new SpecError("meta.goal: base and branch need repo, the folder of the repository");
    }
    return { meta, inputs, state, body, hash: hashSource(source), source };
  } catch (e) {
    if (e instanceof SpecError) throw new PlaybookError(e.message);
    throw e;
  }
}

/** `${inputs.name}` (or `${name}`) filled in from the run's inputs: a concurrency key, a goal's repo or branch. */
export function concurrencyKey(template: string, inputs: Record<string, unknown>): string {
  return template.replace(/\$\{\s*(?:inputs\.)?([A-Za-z_][A-Za-z0-9_]*)\s*\}/g, (_, k: string) => String(inputs[k] ?? ""));
}

/** The input that names a run in lists. */
export function runKey(pb: Pick<Playbook, "meta" | "inputs">, inputs: Record<string, unknown>): string | undefined {
  const k = pb.meta.key ?? Object.entries(pb.inputs).find(([, f]) => f.base === "string" && !f.array && !f.hasDefault)?.[0];
  const v = k ? inputs[k] : undefined;
  return typeof v === "string" && v ? v.slice(0, 60) : undefined;
}
