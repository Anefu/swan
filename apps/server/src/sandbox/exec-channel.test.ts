import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CertAuthority } from "../proxy/ca.js";
import type { Settings } from "../settings.js";
import { DISPATCHER, ExecChannel } from "./exec-channel.js";
import { PodmanRuntime } from "./podman.js";

// The dispatcher runs here under the local bash, as it would inside a container under `podman exec -i`.
describe("ExecChannel", () => {
  let ch: ExecChannel;
  let dir: string;
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "exec-channel-"));
    ch = new ExecChannel("bash", ["-c", DISPATCHER]);
    await ch.start();
  });
  afterAll(async () => {
    ch.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("passes argv as given, with no shell in between", async () => {
    const args = ["two words", "$HOME", "'quoted'", "line\nbreak", "ünïcødé ✓", "-n", ""];
    const r = await ch.run(["printf", "[%s]", ...args]);
    expect(r).toMatchObject({ code: 0, stderr: "", timedOut: false, truncated: false });
    expect(r.stdout).toBe(args.map((a) => `[${a}]`).join(""));
  });

  it("sets the environment, the working directory and stdin", async () => {
    const r = await ch.run(["bash", "-c", 'printf "%s|%s|" "$FOO" "$(pwd -P)"; cat'], { env: { FOO: "a b=c" }, cwd: dir, input: "from stdin\n" });
    expect(r.stdout).toBe(`a b=c|${await fs.realpath(dir)}|from stdin\n`);
  });

  it("returns exit codes and stderr, and 127 for a missing program", async () => {
    expect(await ch.run(["bash", "-c", "echo oops >&2; exit 3"])).toMatchObject({ code: 3, stdout: "", stderr: "oops\n" });
    expect((await ch.run(["no-such-program-here"])).code).toBe(127);
  });

  it("truncates output at maxOutput and says so", async () => {
    const r = await ch.run(["bash", "-c", "head -c 5000 /dev/zero | tr '\\0' x"], { maxOutput: 100 });
    expect(r).toMatchObject({ code: 0, truncated: true });
    expect(r.stdout).toBe("x".repeat(100));
  });

  it("keeps concurrent results apart", async () => {
    const runs = await Promise.all(Array.from({ length: 12 }, (_, i) => ch.run(["bash", "-c", `head -c 200000 /dev/zero | tr '\\0' ${String.fromCharCode(97 + i)}`])));
    runs.forEach((r, i) => expect(r.stdout).toBe(String.fromCharCode(97 + i).repeat(200000)));
  });

  it("kills a command at its timeout and on abort, and keeps working", async () => {
    const t0 = Date.now();
    expect(await ch.run(["sleep", "30"], { timeoutMs: 200 })).toMatchObject({ code: 137, timedOut: true });
    const ac = new AbortController();
    const p = ch.run(["sleep", "30"], { signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    expect((await p).code).toBe(137);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect((await ch.run(["echo", "still here"])).stdout).toBe("still here\n");
  });

  it("fails pending and later commands once the channel closes", async () => {
    const c = new ExecChannel("bash", ["-c", DISPATCHER]);
    await c.start();
    const p = c.run(["sleep", "30"]);
    c.close();
    expect((await p).code).toBe(125);
    expect((await c.run(["true"])).code).toBe(125);
  });

  it("rejects start when the dispatcher cannot run", async () => {
    await expect(new ExecChannel("bash", ["-c", "exit 1"]).start()).rejects.toThrow();
  });
});

// PodmanRuntime against a stand-in `podman` that runs `exec` locally and logs each call.
describe("PodmanRuntime commands", () => {
  let dir: string;
  let rt: PodmanRuntime;
  const calls = async () => (await fs.readFile(path.join(dir, "calls.log"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
  beforeAll(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fake-podman-")));
    const fake = path.join(dir, "podman");
    await fs.writeFile(
      fake,
      `#!/bin/bash\n[ "$1" = exec ] || exit 0\nshift; envs=(); cwd=\nwhile :; do case "$1" in -i) shift;; -w) cwd=$2; shift 2;; -e) envs+=("$2"); shift 2;; *) break;; esac; done\nshift\necho "$1" >> "${dir}/calls.log"\n[ -n "$cwd" ] && cd "$cwd"\nexec env "\${envs[@]}" "$@"\n`,
      { mode: 0o755 },
    );
    rt = new PodmanRuntime({ proxyPort: 1, runtime: { binary: fake } } as unknown as Settings, { fingerprint: "x" } as CertAuthority);
  });
  afterAll(async () => {
    await rt.stopSession("c1");
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("runs every command over one channel, and large stdin with a plain exec", async () => {
    const c = rt.containerName("c1");
    for (let i = 0; i < 5; i++) expect((await rt.exec(c, ["echo", String(i)])).stdout).toBe(`${i}\n`);
    const sh = await rt.execShell(c, "echo $SWAN_CALL; exit 3", { timeoutMs: 10_000, env: { SWAN_CALL: "t1" } });
    expect(sh).toMatchObject({ code: 3, stdout: "t1\n", timedOut: false });
    expect(await calls()).toEqual(["bash"]); // the dispatcher only
    const big = "x".repeat(100_000);
    expect((await rt.exec(c, ["wc", "-c"], { input: big })).stdout.trim()).toBe("100000");
    expect(await calls()).toEqual(["bash", "wc"]);
  });

  // execShell bounds commands with coreutils' timeout, as in the sandbox image.
  const hasTimeout = spawnSync("sh", ["-c", "command -v timeout"]).status === 0;
  it.skipIf(!hasTimeout)("reports a command that outlives its timeout as timed out", async () => {
    const r = await rt.execShell(rt.containerName("c1"), "sleep 30", { timeoutMs: 1000 });
    expect(r).toMatchObject({ timedOut: true });
  });
});
