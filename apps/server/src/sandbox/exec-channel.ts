import { type ChildProcess, spawn } from "node:child_process";
import { errMsg, log } from "../util.js";
import type { RunResult } from "./podman.js";

/**
 * One long-lived shell per container that runs each command it is sent, instead of a `podman exec`
 * per command (~150 ms of client start-up each on a Mac). Requests and results are single lines of
 * base64 fields, so any bytes survive; a writer loop sends results one at a time so they never
 * interleave. Each command runs in a session of its own (setsid), so a kill ends everything it started.
 * Needs bash, coreutils (base64, head, mkfifo, mktemp) and setsid, which the sandbox images have.
 * Kept to few processes per command: each one costs a millisecond or two in the Podman machine.
 *
 * Request:  R <id> <maxOutput> <spec> <stdin>   spec: NUL-terminated cwd, env count, env..., argv...
 *           K <id>                              kill the command's process group
 * Result:   D <id> <exit code> <stdout> <stderr>   at most maxOutput + 1 bytes each (more: truncated)
 * Fields are base64; an empty one is "-" in requests and "" in results.
 */
export const DISPATCHER = String.raw`
D=$(mktemp -d "${"$"}{TMPDIR:-/tmp}/.swan-exec.XXXXXX") || exit 1
S=$(command -v setsid)
F=$D/fifo
mkfifo "$F" || exit 1
if [ "$(printf x | base64 -w0 2>/dev/null; echo .)" = eA==. ]; then enc() { head -c "$N" "$1" | base64 -w0; }; else enc() { head -c "$N" "$1" | base64 | tr -d '
'; }; fi
( exec 3<>"$F"; while IFS= read -r i <&3; do cat "$D/$i.f"; rm -f "$D/$i".*; done ) &
W=$!
run() {
  ( if [ -n "$C" ]; then cd -- "$C" || exit 126; fi; exec $S env "${"$"}{E[@]}" "${"$"}{A[@]}" ) <"$I" >"$D/$1.o" 2>"$D/$1.e" &
  echo $! >"$D/$1.p"
  wait $!
  rc=$?
  { printf 'D %s %s ' "$1" "$rc"; [ -s "$D/$1.o" ] && enc "$D/$1.o"; printf ' '; [ -s "$D/$1.e" ] && enc "$D/$1.e"; printf '
'; } >"$D/$1.t"
  mv "$D/$1.t" "$D/$1.f"
  echo "$1" >"$F"
}
echo READY
while IFS=' ' read -r op id m spec inp; do
  case $op in
    R)
      printf %s "$spec" | base64 -d >"$D/$id.s" || continue
      I=/dev/null
      if [ "$inp" != - ]; then I=$D/$id.i; printf %s "$inp" | base64 -d >"$I"; fi
      { IFS= read -r -d '' C; IFS= read -r -d '' n; E=(); while [ "$n" -gt 0 ] && IFS= read -r -d '' x; do E+=("$x"); n=$((n - 1)); done; A=(); while IFS= read -r -d '' x; do A+=("$x"); done; } <"$D/$id.s"
      N=$((m + 1))
      run "$id" &
      ;;
    K)
      if [ -f "$D/$id.p" ] && read -r p <"$D/$id.p"; then kill -KILL -- "-$p" 2>/dev/null || kill -KILL "$p" 2>/dev/null; fi
      ;;
  esac
done
kill "$W" 2>/dev/null
rm -rf "$D"
`;

/** Larger stdin goes through a plain exec: the shell reads request lines a byte at a time. */
export const CHANNEL_MAX_INPUT = 64 * 1024;

type Pending = { resolve: (r: RunResult) => void; timedOut: boolean; max?: number; timer?: NodeJS.Timeout; onAbort?: () => void; signal?: AbortSignal };

const b64 = (s: string) => (s ? Buffer.from(s, "utf8").toString("base64") : "-");

export class ExecChannel {
  private child: ChildProcess;
  private pending = new Map<string, Pending>();
  private seq = 0;
  private buf = "";
  private ready: Promise<void>;
  closed = false;
  private end: (why: string) => void;

  /** `command args` must start the dispatcher with its stdin and stdout attached (e.g. `podman exec -i <c> bash -c DISPATCHER`). */
  constructor(command: string, args: string[], env?: NodeJS.ProcessEnv) {
    this.child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env });
    let readyResolve!: () => void;
    let readyReject!: (e: Error) => void;
    this.ready = new Promise((res, rej) => ((readyResolve = res), (readyReject = rej)));
    let started = false;
    let stderr = "";
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (chunk: string) => {
      this.buf += chunk;
      for (let nl = this.buf.indexOf("\n"); nl >= 0; nl = this.buf.indexOf("\n")) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        if (!started) {
          if (line === "READY") {
            started = true;
            readyResolve();
          }
          continue;
        }
        this.onFrame(line);
      }
    });
    this.child.stderr!.on("data", (c: Buffer) => (stderr = (stderr + c.toString("utf8")).slice(-2000)));
    this.child.stdin!.on("error", () => {});
    this.end = (why: string) => {
      if (this.closed) return;
      this.closed = true;
      readyReject(new Error(why));
      for (const [id, p] of this.pending) this.finish(id, p, { code: 125, stdout: "", stderr: `the sandbox's command channel closed (${why})`, timedOut: p.timedOut, truncated: false });
    };
    this.child.on("error", (e) => this.end(errMsg(e)));
    // exit, not close: commands still running in the background keep the pipes open.
    this.child.on("exit", (code) => this.end(stderr.trim() || `exit code ${code}`));
  }

  /** Resolves once the dispatcher is running; rejects when it could not start. */
  start(timeoutMs = 10_000): Promise<void> {
    const timer = setTimeout(() => this.close(), timeoutMs);
    return this.ready.finally(() => clearTimeout(timer));
  }

  run(argv: string[], opts: { input?: string; env?: Record<string, string>; cwd?: string; timeoutMs?: number; signal?: AbortSignal; maxOutput?: number } = {}): Promise<RunResult> {
    const id = String(++this.seq);
    const max = opts.maxOutput ?? 2_000_000;
    return new Promise((resolve) => {
      if (this.closed) return resolve({ code: 125, stdout: "", stderr: "the sandbox's command channel is closed", timedOut: false, truncated: false });
      const p: Pending = { resolve, timedOut: false, signal: opts.signal };
      const kill = () => this.child.stdin!.write(`K ${id}\n`);
      if (opts.timeoutMs)
        p.timer = setTimeout(() => {
          p.timedOut = true;
          kill();
        }, opts.timeoutMs);
      if (opts.signal) {
        p.onAbort = kill;
        opts.signal.addEventListener("abort", kill, { once: true });
      }
      this.pending.set(id, p);
      const env = Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`);
      const spec = [opts.cwd ?? "", String(env.length), ...env, ...argv].map((x) => `${x}\0`).join("");
      this.child.stdin!.write(`R ${id} ${max} ${b64(spec)} ${b64(opts.input ?? "")}\n`);
      p.max = max;
      if (opts.signal?.aborted) kill();
    });
  }

  close() {
    if (this.closed) return;
    this.end("closed");
    this.child.stdin!.end();
    this.child.kill("SIGKILL");
  }

  private onFrame(line: string) {
    const [tag, id, rc, out, err] = line.split(" ");
    const p = id ? this.pending.get(id) : undefined;
    if (tag !== "D" || !p || err === undefined) {
      log.warn("runtime", `exec channel: unexpected output, closing it`);
      this.close();
      return;
    }
    const max = p.max ?? Infinity;
    const o = Buffer.from(out ?? "", "base64");
    const e = Buffer.from(err, "base64");
    const text = (b: Buffer) => b.subarray(0, max).toString("utf8");
    this.finish(id!, p, { code: Number(rc), stdout: text(o), stderr: text(e), timedOut: p.timedOut, truncated: o.length > max || e.length > max });
  }

  private finish(id: string, p: Pending, r: RunResult) {
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (p.onAbort) p.signal?.removeEventListener("abort", p.onAbort);
    p.resolve(r);
  }
}
