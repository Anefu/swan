// The isolated engine a playbook body runs in: QuickJS compiled to WebAssembly, with no file
// system, network, clock or randomness. The body reaches outside only through `__host` calls, which
// Swan checks, records and replays (runner.ts). Node's `vm` is not an isolation boundary; this is.

import { createHash } from "node:crypto";
import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import { newQuickJSWASMModuleFromVariant, type QuickJSContext, type QuickJSHandle, type QuickJSRuntime, type QuickJSWASMModule } from "quickjs-emscripten-core";
import { durationMs } from "./spec.js";

let loaded: Promise<QuickJSWASMModule> | null = null;
export const quickjs = () => (loaded ??= newQuickJSWASMModuleFromVariant(variant));

/** An error a host call returns to the body, as one of the classes the body can catch. */
export class HostError extends Error {
  constructor(
    readonly kind: "RunError" | "LimitError" | "ApprovalError" | "OutputError" | "TimeoutError" | "PlaybookError" | "StopError" | "CheckError",
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** Stops the body for good (a replay that went another way, a stop): not catchable by the playbook. */
export class FatalError extends Error {}

class CpuLimit extends Error {}
const isInterrupt = (m: unknown) => /interrupted/i.test(String(m));

const MEMORY_LIMIT = 64 * 1024 * 1024;
const STACK_LIMIT = 1024 * 1024;
const CPU_SLICE_MS = 5_000; // running without calling anything this long is an endless loop

/** Sorted keys, so equal values hash the same whatever order they were built in. */
export function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  return v;
}
export const stableHash = (v: unknown) => createHash("sha256").update(JSON.stringify(canonical(v)) ?? "undefined").digest("hex").slice(0, 16);

// The API a playbook sees. Everything that touches the world is one `call` to the host.
const PRELUDE = String.raw`
(() => {
"use strict";
const host = globalThis.__host, hashOf = globalThis.__hash, msOf = globalThis.__ms, logOut = globalThis.__log;
delete globalThis.__host; delete globalThis.__hash; delete globalThis.__ms; delete globalThis.__log;

class PlaybookError extends Error { constructor(message, extra) { super(message); this.name = "PlaybookError"; if (extra) Object.assign(this, extra); } }
const named = (n) => class extends PlaybookError { constructor(m, e) { super(m, e); this.name = n; } };
const RunError = named("RunError"), LimitError = named("LimitError"), ApprovalError = named("ApprovalError");
const OutputError = named("OutputError"), TimeoutError = named("TimeoutError"), StopError = named("StopError"), CheckError = named("CheckError");
const ERRORS = { PlaybookError, RunError, LimitError, ApprovalError, OutputError, TimeoutError, StopError, CheckError };
class EndSignal { constructor(reason) { this.reason = reason; } }

async function call(kind, args) {
  const r = JSON.parse(await host(kind, JSON.stringify(args === undefined ? null : args)));
  if (r.ok) return r.value;
  throw new (ERRORS[r.error.name] || PlaybookError)(r.error.message, r.error.extra);
}
const ms = (d) => msOf(typeof d === "number" ? String(d) + "ms" : String(d));
const canonical = (v) => Array.isArray(v) ? v.map(canonical) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v;

const RealDate = Date;
const clockError = () => new PlaybookError("Playbooks can't read the clock: use now(), the recorded time, so a replay takes the same path.");
globalThis.Date = new Proxy(RealDate, {
  construct(t, args) { if (!args.length) throw clockError(); return new t(...args); },
  apply() { throw clockError(); },
  get(t, p) { if (p === "now") return () => { throw clockError(); }; return Reflect.get(t, p); },
});
Math.random = () => { throw new PlaybookError("Math.random isn't available (a replay must take the same path): use hash() for stable values."); };

const APPROVALS = ["always", "when-present", "never"];
class Command {
  constructor(strings, values) { this.strings = strings; this.values = values; this.opts = {}; this.parse = null; this.poll = null; }
  approval(mode, o) {
    if (!APPROVALS.includes(mode)) throw new PlaybookError("approval() takes " + APPROVALS.map((a) => JSON.stringify(a)).join(", "));
    this.opts.approval = mode; if (o && o.timeout !== undefined) this.opts.approvalTimeout = ms(o.timeout); return this;
  }
  timeout(d) { this.opts.timeout = ms(d); return this; }
  nothrow() { this.opts.nothrow = true; return this; }
  json() { this.parse = { kind: "json" }; return this; }
  text(re) { this.parse = { kind: "text", re: re === undefined ? undefined : re instanceof RegExp ? re : new RegExp(String(re)) }; return this; }
  lines() { this.parse = { kind: "lines" }; return this; }
  until(pred, o) {
    if (typeof pred !== "function") throw new PlaybookError("until() takes a function: (value) => boolean");
    o = o || {}; this.poll = { pred, every: o.every === undefined ? "30s" : o.every, timeout: o.timeout === undefined ? "10m" : o.timeout }; return this;
  }
  get line() { let s = this.strings[0]; for (let i = 0; i < this.values.length; i++) s += "\${…}" + this.strings[i + 1]; return s; }
  async once() {
    const r = await call("run", { strings: this.strings, values: this.values, ...this.opts, parse: this.parse ? this.parse.kind : undefined });
    if (!this.parse) return r;
    const out = r.stdout;
    if (this.parse.kind === "json") {
      try { return JSON.parse(out); } catch (e) { throw new OutputError("not JSON: " + out.slice(0, 200), { stdout: out }); }
    }
    if (this.parse.kind === "lines") return out.split("\n").map((l) => l.trim()).filter(Boolean);
    const t = out.trim();
    if (this.parse.re && !this.parse.re.test(t)) throw new OutputError("output " + JSON.stringify(t.slice(0, 200)) + " doesn't match " + String(this.parse.re), { stdout: out });
    return t;
  }
  async exec() {
    if (!this.poll) return this.once();
    const deadline = new RealDate(await call("now", { poll: true })).getTime() + ms(this.poll.timeout);
    for (;;) {
      const v = await this.once();
      if (await this.poll.pred(v)) return v;
      if ((await now()).getTime() + ms(this.poll.every) > deadline) throw new TimeoutError("still not done after " + this.poll.timeout + ": " + this.line, { last: v });
      await sleep(this.poll.every);
      await call("again"); // not in the record: that round is over
    }
  }
  then(a, b) { return this.exec().then(a, b); }
  catch(b) { return this.exec().catch(b); }
  finally(f) { return this.exec().finally(f); }
}

function run(strings, ...values) {
  if (!strings || !Array.isArray(strings.raw)) throw new PlaybookError("run is a tagged template: run\x60cmd \${x}\x60");
  return new Command(Array.from(strings.raw), values.map((v) => v === undefined ? { __undefined: true } : v));
}
async function now() { return new RealDate(await call("now")); }
function sleep(d) { return call("sleep", { ms: ms(d), label: String(d) }); }
function until(date) {
  const t = date instanceof RealDate ? date.toISOString() : String(date);
  if (isNaN(new RealDate(t).getTime())) throw new PlaybookError("until() takes a Date or an ISO date string");
  return call("sleep", { until: t, label: t });
}
async function agent(o) {
  if (!o || typeof o.prompt !== "string" || !o.prompt.trim()) throw new PlaybookError("agent() needs a prompt");
  if (!o.output || typeof o.output !== "object") throw new PlaybookError("agent() needs output: the shape of its answer, e.g. { healthy: \"boolean\" }");
  if (o.as !== undefined && !/^[a-z0-9][a-z0-9-]{0,40}$/.test(String(o.as))) throw new PlaybookError("agent() as: a short name in lowercase letters, digits and dashes, e.g. \"builder\"");
  const { check, tries, stuck, ...rest } = o;
  if (check === undefined) return call("agent", rest);
  if (!check || typeof check !== "object" || !Object.keys(check).length) throw new PlaybookError("agent() check: an object of named checks, e.g. { tests: () => run\x60npm test\x60 }");
  const names = Object.keys(check);
  for (const n of names) if (!(typeof check[n] === "function" || check[n] instanceof Command)) throw new PlaybookError("agent() check " + JSON.stringify(n) + ": a function or a run\x60…\x60");
  if (tries !== undefined && !(Number.isInteger(tries) && tries > 0)) throw new PlaybookError("agent() tries: a whole number of 1 or more");
  if (stuck !== undefined && stuck !== "wait" && stuck !== "throw") throw new PlaybookError("agent() stuck: \"wait\" (the default) or \"throw\"");
  const max = tries === undefined ? 5 : tries;
  // What the user said to go on without, in this step or an earlier one of this run.
  let skip = ((await call("checks", { names, tries: max })) || {}).skip || [];
  let r = await call("agent", { ...rest, keep: true });
  for (let n = 1; ; n++) {
    let bad = null;
    for (const name of names) {
      if (skip.includes(name)) continue;
      await call("checks", { name, status: "running" });
      const why = await failed(check[name]);
      await call("checks", { name, status: why === null ? "passed" : "failed", output: why === null ? undefined : why });
      if (why !== null) { bad = { name, output: why }; break; }
    }
    if (!bad) return r.value;
    let said;
    if (n >= max) {
      if (stuck === "throw") throw new CheckError(bad.name + " still fails after " + max + (max === 1 ? " try" : " tries"), { check: bad.name, output: bad.output });
      const answer = await call("stuck", { check: bad.name, output: bad.output, tries: max });
      if (answer.skip) { skip = answer.skip; n = 0; continue; }
      said = answer.comment;
      n = 0;
    }
    await call("checks", { names, tries: max, try: n + 1 });
    r = await call("agent", { ...rest, keep: true, ref: r.ref, failed: bad, said });
  }
}
// What a check found wrong, or null. A command that fails, false and a thrown OutputError or TimeoutError are failures; anything else thrown is the playbook's own mistake.
async function failed(c) {
  const last = (s) => { s = String(s || "").trim(); return s.length > 12000 ? "…" + s.slice(-12000) : s; };
  try {
    const v = typeof c === "function" ? await c() : await c;
    if (v === false) return "The check returned false.";
    if (v && typeof v === "object" && typeof v.code === "number" && v.code !== 0) return last(v.stdout + "\n" + v.stderr) || "exit code " + v.code;
    return null;
  } catch (e) {
    if (e instanceof RunError) return last((e.stdout || "") + "\n" + (e.stderr || "")) || e.message;
    if (e instanceof OutputError || e instanceof TimeoutError) return e.message;
    throw e;
  }
}
function ask(question, o) {
  if (!question || typeof question !== "string") throw new PlaybookError("ask() needs a question");
  o = o || {};
  if (o.options !== undefined && !Array.isArray(o.options)) throw new PlaybookError("ask() options: a list of answers");
  return call("ask", { question, detail: o.detail === undefined ? undefined : String(o.detail), options: (o.options || []).map(String), timeout: o.timeout === undefined ? undefined : ms(o.timeout) });
}
function comments() { return call("comments"); }
function stage(name, o) {
  if (!name || typeof name !== "string") throw new PlaybookError("stage() needs a name");
  o = o || {};
  const link = o.link === undefined ? undefined : typeof o.link === "string" ? { url: o.link } : { url: String(o.link.url), label: o.link.label === undefined ? undefined : String(o.link.label) };
  return call("stage", { name, title: o.title === undefined ? undefined : String(o.title), link });
}
function nextStage() { return call("nextStage"); }
function waiting(what) { return call("waiting", { what: what ? String(what) : "" }); }
function approve(question, o) { return call("approve", { question: String(question), timeout: o && o.timeout !== undefined ? ms(o.timeout) : undefined }); }
function notify(text) { return call("notify", { text: String(text) }); }
function suggest(s) {
  if (!s || !s.title) throw new PlaybookError("suggest() needs a title");
  return call("suggest", { title: String(s.title), detail: s.detail === undefined ? undefined : String(s.detail), kind: String(s.kind || "suggestion"), key: s.key === undefined ? undefined : String(s.key), actions: s.actions || ["accept", "dismiss"] });
}
function decisions() { return call("decisions"); }
function checkpoint(summary) { return call("checkpoint", { state: JSON.parse(JSON.stringify(globalThis.state)), summary: summary === undefined ? undefined : String(summary) }); }
async function end(reason) { await call("end", { reason: reason === undefined ? "" : String(reason) }); throw new EndSignal(reason); }
function playbook(name, inputs) { return call("playbook", { name: String(name), inputs: inputs || {} }); }
function hash(x) { return hashOf(JSON.stringify(canonical(x === undefined ? null : x))); }
const show = (a) => typeof a === "string" ? a : (() => { try { return JSON.stringify(a); } catch (e) { return String(a); } })();
const log = (...a) => logOut(a.map(show).join(" "));
globalThis.console = { log, info: log, warn: log, error: log, debug: log };

const deepFreeze = (o) => { if (o && typeof o === "object") { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; };
Object.assign(globalThis, { run, now, sleep, until, agent, ask, comments, stage, nextStage, waiting, approve, notify, suggest, decisions, checkpoint, end, playbook, hash, log,
  PlaybookError, RunError, LimitError, ApprovalError, OutputError, TimeoutError, StopError, CheckError, __EndSignal: EndSignal, __deepFreeze: deepFreeze });
})();
`;

const CPU_RESULT: EngineResult = { ok: false, error: { name: "LimitError", message: `The playbook ran for ${CPU_SLICE_MS / 1000}s without calling anything (an endless loop?).` } };

export type HostCall = (kind: string, args: unknown) => Promise<unknown>;

export interface EngineResult {
  ok: boolean;
  value?: unknown; // what the body returned
  ended?: { reason: string }; // end() was called
  error?: { name: string; message: string; line?: number };
}

/**
 * One body in one QuickJS context. The host function gets each call; a HostError it throws is
 * thrown in the body as that class, a FatalError ends the body for good.
 */
export class Engine {
  private rt!: QuickJSRuntime;
  private vm!: QuickJSContext;
  private sliceStart = 0;
  private killed: Error | null = null;
  private cpuHit = false; // stays interrupted: a catch in the body can't carry on
  private disposed = false;
  private pending = new Set<{ dispose(): void }>(); // calls not answered yet: freed with the engine, or QuickJS aborts for every run
  private fail!: (e: Error) => void;
  private failed = new Promise<never>((_, rej) => (this.fail = rej));

  private constructor(
    private host: HostCall,
    private onLog: (text: string) => void,
  ) {
    this.failed.catch(() => {});
  }

  static async create(host: HostCall, onLog: (text: string) => void = () => {}): Promise<Engine> {
    const e = new Engine(host, onLog);
    const qjs = await quickjs();
    e.rt = qjs.newRuntime();
    e.rt.setMemoryLimit(MEMORY_LIMIT);
    e.rt.setMaxStackSize(STACK_LIMIT);
    e.rt.setInterruptHandler(() => {
      if (e.killed) return true;
      if (Date.now() - e.sliceStart > CPU_SLICE_MS) e.cpuHit = true;
      return e.cpuHit;
    });
    e.vm = e.rt.newContext();
    e.install();
    return e;
  }

  private install() {
    const vm = this.vm;
    const fn = (name: string, f: (...args: QuickJSHandle[]) => QuickJSHandle | { error: QuickJSHandle } | undefined) => {
      const h = vm.newFunction(name, f);
      vm.setProp(vm.global, name, h);
      h.dispose();
    };
    fn("__host", (kindH, argsH) => {
      const kind = vm.getString(kindH);
      const args = JSON.parse(vm.getString(argsH)) as unknown;
      const d = vm.newPromise();
      this.pending.add(d);
      const settle = (json: string) => {
        if (this.disposed) return;
        const s = vm.newString(json);
        d.resolve(s);
        s.dispose();
        this.pending.delete(d);
        d.dispose();
        this.pump();
      };
      this.host(kind, args).then(
        (v) => settle(JSON.stringify({ ok: true, value: v === undefined ? null : v })),
        (e: unknown) => {
          if (e instanceof HostError) settle(JSON.stringify({ ok: false, error: { name: e.kind, message: e.message, extra: e.extra } }));
          else this.kill(e instanceof Error ? e : new Error(String(e)));
        },
      );
      return d.handle;
    });
    fn("__hash", (h) => vm.newString(stableHash(JSON.parse(vm.getString(h)))));
    fn("__ms", (h) => {
      try {
        return vm.newNumber(durationMs(vm.getString(h).replace(/^(\d+(?:\.\d+)?)ms$/, (_, n: string) => `${n}ms`)));
      } catch (e) {
        return { error: vm.newError((e as Error).message) };
      }
    });
    fn("__log", (h) => {
      this.onLog(vm.getString(h).slice(0, 4000));
      return undefined;
    });
    this.eval(PRELUDE, "prelude.js");
  }

  private eval(code: string, file: string): QuickJSHandle {
    this.sliceStart = Date.now();
    const r = this.vm.evalCode(code, file);
    if (r.error) {
      const err = this.vm.dump(r.error) as { message?: string; stack?: string };
      r.error.dispose();
      if (isInterrupt(err?.message) && !this.killed) throw new CpuLimit();
      throw new Error(`${file}: ${err?.message ?? String(err)}`);
    }
    return r.value;
  }

  private pump() {
    if (this.disposed) return;
    this.sliceStart = Date.now();
    const r = this.rt.executePendingJobs();
    if (r.error) {
      const err = this.vm.dump(r.error) as { message?: string };
      r.error.dispose();
      this.kill(isInterrupt(err?.message) && !this.killed ? new CpuLimit() : new Error(err?.message ?? "the playbook failed"));
    }
  }

  /** End the body: host calls left waiting never return, and the run's promise rejects with `e`. */
  kill(e: Error) {
    if (this.killed) return;
    this.killed = e;
    this.fail(e);
  }

  /** Run the body with these globals. Resolves when it returns, throws, calls end() or is killed. */
  async run(body: string, globals: { inputs: unknown; state: unknown; meta: unknown }): Promise<EngineResult> {
    const g = this.eval(
      `globalThis.inputs = __deepFreeze(${JSON.stringify(globals.inputs)}); globalThis.meta = __deepFreeze(${JSON.stringify(globals.meta)}); globalThis.state = ${JSON.stringify(globals.state ?? {})};`,
      "globals.js",
    );
    g.dispose();
    // The body is wrapped in an async function, so top-level await and `return` work; the wrapper
    // turns end() into a result rather than an error.
    const wrapped = `(async () => { try { const __v = await (async () => {\n${body}\n})(); return { ok: true, value: __v === undefined ? null : JSON.parse(JSON.stringify(__v)) }; } catch (e) {
  if (e instanceof __EndSignal) return { ok: true, ended: { reason: e.reason === undefined ? "" : String(e.reason) } };
  const m = /:(\\d+)(?::\\d+)?\\)?\\s*$/m.exec(String(e && e.stack || "").split("\\n").find((l) => l.includes("playbook.js")) || "");
  return { ok: false, error: { name: String(e && e.name || "Error"), message: String(e && e.message !== undefined ? e.message : e), line: m ? Number(m[1]) - 1 : undefined } };
} })()`;
    let h: QuickJSHandle;
    try {
      h = this.eval(wrapped, "playbook.js");
    } catch (e) {
      if (e instanceof CpuLimit) return CPU_RESULT;
      return { ok: false, error: { name: "SyntaxError", message: (e as Error).message.replace(/^playbook\.js: /, "") } };
    }
    const settled = this.vm.resolvePromise(h);
    h.dispose();
    this.pump();
    try {
      const r = await Promise.race([settled, this.failed]);
      if (r.error) {
        const err = this.vm.dump(r.error) as { message?: string };
        r.error.dispose();
        return { ok: false, error: { name: "Error", message: err?.message ?? "the playbook failed" } };
      }
      const out = this.vm.dump(r.value) as EngineResult;
      r.value.dispose();
      return this.cpuHit ? CPU_RESULT : out;
    } catch (e) {
      if (e instanceof CpuLimit || this.cpuHit) return CPU_RESULT;
      throw e;
    }
  }

  /** The user edited the run's state: the body's `state` object takes the new values in place. */
  replaceState(next: Record<string, unknown>) {
    if (this.disposed || this.killed) return;
    const h = this.eval(`(() => { const s = globalThis.state; for (const k of Object.keys(s)) delete s[k]; Object.assign(s, ${JSON.stringify(next)}); })()`, "state.js");
    h.dispose();
  }

  dispose() {
    if (this.disposed) return;
    this.killed ??= new Error("disposed");
    this.disposed = true;
    for (const d of this.pending) d.dispose();
    this.pending.clear();
    try {
      this.vm.dispose();
      this.rt.dispose();
    } catch {
      // handles still held by promises that never settled: the memory goes with the runtime
    }
  }
}
