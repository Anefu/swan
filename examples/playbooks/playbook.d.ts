// What a playbook can call, for editors and type checking. Put it next to your playbooks (or
// reference it with /// <reference path="playbook.d.ts" />). Swan doesn't read it: types are
// stripped before a playbook runs. docs/design/playbooks.md describes each call.

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

type Duration = string | number; // "30s", "25m", "2h", "60d", or milliseconds

interface Command<T = CommandResult> extends PromiseLike<T> {
  /** Parse stdout as JSON; malformed output throws OutputError. */
  json<J = any>(): Command<J>; // eslint-disable-line @typescript-eslint/no-explicit-any
  /** Trimmed stdout, checked against the pattern when given. */
  text(re?: RegExp | string): Command<string>;
  /** Non-empty lines of stdout. */
  lines(): Command<string[]>;
  /** Run again until the predicate holds, waiting `every` between tries, at most `timeout` (TimeoutError). */
  until(pred: (v: T) => boolean | Promise<boolean>, o?: { every?: Duration; timeout?: Duration }): Command<T>;
  /** always: wait for the user; when-present: ask if they are at Swan, otherwise meta.whenAway; never: pre-approved. */
  approval(mode: "always" | "when-present" | "never", o?: { timeout?: Duration }): Command<T>;
  /** The command's own timeout: 30 minutes by default for a check or a goal's command, otherwise `bashTimeoutMs` (2 minutes). */
  timeout(d: Duration): Command<T>;
  /** Return a non-zero exit instead of throwing RunError. */
  nothrow(): Command<T>;
  catch<R = never>(f: (e: unknown) => R | PromiseLike<R>): Promise<T | R>;
  finally(f: () => void): Promise<T>;
}

/** Runs in the persona's sandbox under its rules. Every ${} value is shell-quoted as one word. */
declare function run(strings: TemplateStringsArray, ...values: unknown[]): Command;

/** One agent call in a fresh context: it sees only `sees` (and its tools) and must answer in `output`'s shape. */
declare function agent<T = any>(o: {
  prompt: string;
  sees?: unknown;
  output: Record<string, unknown>;
  /** Only these tools (and its answer). In a goal, "agent" lets it start sub-agents, which it can by default. */
  tools?: string[];
  /** "provider/model", such as "copilot/gpt-5"; without it, the persona's. */
  model?: string;
  limits?: { turns?: number; time?: Duration };
  /** A named agent: steps with the same name go on in one context, so it remembers its earlier ones. Without a name, every step starts fresh. One step at a time per name. */
  as?: string;
  /** What must pass before its work counts, by name. Swan runs them in order once the agent answers; the first that fails goes back to the same agent, then all run again. A failing command, or false, is a failure. */
  check?: Record<string, Command | (() => unknown)>;
  /** How often the agent may try (5). */
  tries?: number;
  /** After the last try: "wait" for the user (the default), whose comment starts a new round and who can also go on without that check, or "throw" CheckError. */
  stuck?: "wait" | "throw";
}): Promise<T>; // eslint-disable-line @typescript-eslint/no-explicit-any
/** A decision with no command attached; a denial throws ApprovalError. */
declare function approve(question: string, o?: { timeout?: Duration }): Promise<true>;
/** Ask the user and wait: they pick an option, write a comment, or both. With a timeout, the question is withdrawn and this returns null. `detail` is markdown. */
declare function ask(question: string, o?: { detail?: string; options?: string[]; timeout?: Duration }): Promise<{ option?: string; comment?: string } | null>;
/** What the user said on the run's page that no agent has read; a new comment ends the sleep() the run is in. In a goal, the next agent step reads what is waiting, also when the playbook calls this. */
declare function comments(): Promise<{ text: string; at: string }[]>;
/** Goals (meta.goal): move to a stage your code runs; also sets the goal's title, and the link to its merge request. */
declare function stage(name: string, o?: { title?: string; link?: string | { url: string; label?: string } }): Promise<null>;
/** Goals: move to the next stage the agent set; null when none are left. */
declare function nextStage(): Promise<string | null>;
/** Show that the run waits on someone or something else ("Ines to approve"), until its next agent step or stage, or waiting(""). */
declare function waiting(what: string): Promise<null>;
declare function notify(text: string): Promise<void>;
/** Durable waits: stored wake-up times that survive restarts. A comment on its page ends the sleep() of a run that reads comments() early, never an until(). */
declare function sleep(d: Duration): Promise<void>;
declare function until(date: Date | string): Promise<void>;
/** Save `state` (checked against meta.state) and start a fresh record. */
declare function checkpoint(summary?: string): Promise<void>;
declare function end(reason?: string): Promise<never>;
/** Another playbook as a step (one level deep). */
declare function playbook(name: string, inputs?: Record<string, unknown>): Promise<{ value: unknown; reason: string }>;
/** A stable hash of any JSON value. */
declare function hash(x: unknown): string;
/** The recorded time: the same on a replay. */
declare function now(): Promise<Date>;
declare function log(...a: unknown[]): void;

declare const inputs: Readonly<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
declare const state: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
declare const meta: Readonly<Record<string, unknown>>;

declare class PlaybookError extends Error {}
declare class RunError extends PlaybookError {
  code: number;
  stdout: string;
  stderr: string;
}
declare class OutputError extends PlaybookError {}
declare class ApprovalError extends PlaybookError {}
declare class TimeoutError extends PlaybookError {}
declare class LimitError extends PlaybookError {}
declare class StopError extends PlaybookError {}
declare class CheckError extends PlaybookError {
  check: string;
  output: string;
}
