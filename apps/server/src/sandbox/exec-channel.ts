import { type ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { errMsg, log } from "../util.js";
import type { RunResult } from "./podman.js";
import type { OnOutput } from "./runtime.js";

/**
 * One long-lived shell per container that runs each command it is sent, instead of a `podman exec`
 * per command (~150 ms of client start-up each on a Mac). Requests and results are single lines of
 * base64 fields, so any bytes survive; a writer loop sends results one at a time so they never
 * interleave. Each command runs in a session of its own (setsid), so a kill ends everything it started.
 * Needs bash, coreutils (base64, head, mkfifo, mktemp) and setsid, which the sandbox images have.
 * Kept to few processes per command: each one costs a millisecond or two in the Podman machine.
 *
 * Request:  R <id> <maxOutput> <live> <spec> <stdin>   spec: NUL-terminated cwd, env count, env..., argv...
 *           K <id>                              kill the command's process group
 * Live:     O <id> <o|e> <skipped> <bytes>      with live=1: new stdout (o) or stderr (e) every 0.2 s while
 *                                               it runs, all before its result; skipped: bytes left out
 *                                               (only the last LIVE_MAX of each poll are sent)
 * Result:   D <id> <exit code> <stdout> <stderr>   at most maxOutput + 1 bytes each (more: truncated)
 * Fields are base64; an empty one is "-" in requests and "" in results.
 */
export const DISPATCHER = String.raw`
D=$(mktemp -d "${"$"}{TMPDIR:-/tmp}/.swan-exec.XXXXXX") || exit 1
S=$(command -v setsid)
F=$D/fifo
mkfifo "$F" || exit 1
if [ "$(printf x | base64 -w0 2>/dev/null; echo .)" = eA==. ]; then b64() { base64 -w0; }; else b64() { base64 | tr -d '
'; }; fi
enc() { head -c "$N" "$1" | b64; }
( exec 3<>"$F"; while IFS= read -r i <&3; do cat "$D/$i"; rm -f "$D/$i"; done ) &
W=$!
# However the dispatcher ends (stdin closed, a signal), nothing it started outlives it.
cleanup() {
  for f in "$D"/*.w "$D"/*.p; do [ -f "$f" ] && read -r x <"$f" && { kill -KILL -- "-$x" 2>/dev/null || kill -KILL "$x" 2>/dev/null; }; done
  kill -KILL $(jobs -p) 2>/dev/null
  rm -rf "$D"
}
trap cleanup EXIT
trap 'exit 143' TERM HUP INT
send() { mv "$D/$1.t" "$D/$1"; echo "$1" >"$F"; }
part() {
  local n=$(($4 - $5)) skip=0
  if [ "$n" -gt 262144 ]; then skip=$((n - 262144)); fi
  { printf 'O %s %s %s ' "$1" "$2" "$skip"; tail -c +$(($5 + skip + 1)) "$3" | head -c $((n - skip)) | b64; printf '
'; } >"$D/$1.c$k.t"
  send "$1.c$k"
  k=$((k + 1))
}
watch() {
  local o=0 e=0 so se k=0
  while sleep 0.2; do
    so=$(($(wc -c <"$D/$1.o" 2>/dev/null))); se=$(($(wc -c <"$D/$1.e" 2>/dev/null)))
    if [ "$so" -gt "$o" ]; then part "$1" o "$D/$1.o" "$so" "$o"; o=$so; fi
    if [ "$se" -gt "$e" ]; then part "$1" e "$D/$1.e" "$se" "$e"; e=$se; fi
  done
}
run() {
  ( if [ -n "$C" ]; then cd -- "$C" || exit 126; fi; exec $S env "${"$"}{E[@]}" "${"$"}{A[@]}" ) <"$I" >"$D/$1.o" 2>"$D/$1.e" &
  local c=$! t=
  echo $c >"$D/$1.p"
  if [ "$L" = 1 ]; then watch "$1" & t=$!; echo $t >"$D/$1.w"; fi
  wait $c
  rc=$?
  if [ -n "$t" ]; then kill "$t" 2>/dev/null; wait "$t" 2>/dev/null; fi
  { printf 'D %s %s ' "$1" "$rc"; [ -s "$D/$1.o" ] && enc "$D/$1.o"; printf ' '; [ -s "$D/$1.e" ] && enc "$D/$1.e"; printf '
'; } >"$D/$1.f.t"
  rm -f "$D/$1.o" "$D/$1.e" "$D/$1.p" "$D/$1.w" "$D/$1.s" "$D/$1.i"
  send "$1.f"
}
echo READY
while IFS=' ' read -r op id m L spec inp; do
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
exit 0
`;

/** Larger stdin goes through a plain exec: the shell reads request lines a byte at a time. */
export const CHANNEL_MAX_INPUT = 64 * 1024;

type Pending = {
  resolve: (r: RunResult) => void;
  timedOut: boolean;
  max?: number;
  timer?: NodeJS.Timeout;
  onAbort?: () => void;
  signal?: AbortSignal;
  onOutput?: OnOutput;
  decoders?: { o: StringDecoder; e: StringDecoder };
};

const b64 = (s: string) => (s ? Buffer.from(s, "utf8").toString("base64") : "-");

/** Channels still open, killed when Swan's process exits. */
const open = new Set<ExecChannel>();
process.once("exit", () => {
  for (const ch of open) ch.kill();
});

export class ExecChannel {
  private child: ChildProcess;
  private pending = new Map<string, Pending>();
  private seq = 0;
  private buf = "";
  private ready: Promise<void>;
  closed = false;
  private exited = false;
  private end: (why: string) => void;

  /** `command args` must start the dispatcher with its stdin and stdout attached (e.g. `podman exec -i <c> bash -c DISPATCHER`). */
  constructor(command: string, args: string[], env?: NodeJS.ProcessEnv) {
    // Its own process group, so closing ends everything it started here and nothing else.
    this.child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env, detached: true });
    open.add(this);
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
    this.child.on("exit", (code) => {
      this.exited = true;
      this.killGroup(); // whatever is left of its group (the group can't be reused while it has members)
      open.delete(this);
      this.end(stderr.trim() || `exit code ${code}`);
    });
  }

  /** Resolves once the dispatcher is running; rejects when it could not start. */
  start(timeoutMs = 10_000): Promise<void> {
    const timer = setTimeout(() => this.close(), timeoutMs);
    return this.ready.finally(() => clearTimeout(timer));
  }

  run(argv: string[], opts: { input?: string; env?: Record<string, string>; cwd?: string; timeoutMs?: number; signal?: AbortSignal; maxOutput?: number; onOutput?: OnOutput } = {}): Promise<RunResult> {
    const id = String(++this.seq);
    const max = opts.maxOutput ?? 2_000_000;
    return new Promise((resolve) => {
      if (this.closed) return resolve({ code: 125, stdout: "", stderr: "the sandbox's command channel is closed", timedOut: false, truncated: false });
      const p: Pending = { resolve, timedOut: false, signal: opts.signal, onOutput: opts.onOutput };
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
      this.child.stdin!.write(`R ${id} ${max} ${opts.onOutput ? 1 : 0} ${b64(spec)} ${b64(opts.input ?? "")}\n`);
      p.max = max;
      if (opts.signal?.aborted) kill();
    });
  }

  /**
   * Ends the dispatcher: closing its stdin lets it clean up (its writer, watchers and commands, its
   * temporary folder; inside a container this is all that reaches it). A dispatcher that hasn't
   * exited a second later is killed with its process group.
   */
  close() {
    if (this.closed) return;
    this.end("closed");
    this.child.stdin!.end();
    setTimeout(() => this.kill(), 1000).unref();
  }

  /** The dispatcher's process group, at once (Swan is exiting, or it didn't stop when asked). */
  kill() {
    if (this.exited) return;
    this.child.stdin!.end();
    this.killGroup();
    this.child.kill("SIGKILL");
  }

  /** The pid of the program started (podman, or bash in tests); it leads the channel's process group. */
  get pid(): number | undefined {
    return this.child.pid;
  }

  private killGroup() {
    if (!this.child.pid) return;
    try {
      process.kill(-this.child.pid, "SIGKILL");
    } catch {
      // the group is gone already
    }
  }

  private onFrame(line: string) {
    const [tag, id, rc, out, err] = line.split(" ");
    const p = id ? this.pending.get(id) : undefined;
    if (tag === "O" && (rc === "o" || rc === "e") && err !== undefined) {
      if (!p?.onOutput) return;
      p.decoders ??= { o: new StringDecoder("utf8"), e: new StringDecoder("utf8") };
      if (Number(out) > 0) p.decoders[rc] = new StringDecoder("utf8"); // bytes were skipped: start afresh
      const text = p.decoders[rc].write(Buffer.from(err, "base64"));
      if (text) p.onOutput(rc === "o" ? "stdout" : "stderr", text);
      return;
    }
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
