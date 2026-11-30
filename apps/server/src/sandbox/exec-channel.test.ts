import { spawn, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CertAuthority } from "../proxy/ca.js";
import type { Settings } from "../settings.js";
import { DISPATCHER, ExecChannel } from "./exec-channel.js";
import { PodmanRuntime } from "./podman.js";
import { groupMembers, runAndExit } from "./exit-test-helper.js";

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

  it("streams output while a command runs when asked, before its result, which stays whole", async () => {
    const seen: { stream: string; text: string; at: number }[] = [];
    const t0 = Date.now();
    const r = await ch.run(["bash", "-c", "echo one; sleep 0.6; echo two >&2; sleep 0.6; printf 'ünïcødé ✓'"], { onOutput: (stream, text) => seen.push({ stream, text, at: Date.now() - t0 }) });
    expect(r).toMatchObject({ code: 0, stdout: "one\nünïcødé ✓", stderr: "two\n" });
    const out = seen.filter((s) => s.stream === "stdout").map((s) => s.text).join("");
    expect(seen.filter((s) => s.stream === "stderr").map((s) => s.text).join("")).toBe("two\n");
    // Everything up to the last poll before the end came while it ran; the rest is in the result.
    expect(out.startsWith("one\n")).toBe(true);
    expect(seen[0]!.at).toBeLessThan(600);
    // Commands without it get no live frames, and the channel keeps working.
    expect((await ch.run(["echo", "plain"])).stdout).toBe("plain\n");
  });

  it("sends only the end of a flood in each poll", async () => {
    let got = "";
    const r = await ch.run(["bash", "-c", "head -c 600000 /dev/zero | tr '\\0' x; sleep 0.5"], { onOutput: (_s, t) => (got += t) });
    expect(r.stdout.length).toBe(600000);
    expect(got.length).toBeGreaterThan(0);
    expect(got.length).toBeLessThanOrEqual(262144);
  });

  it("fails pending and later commands once the channel closes", async () => {
    const c = new ExecChannel("bash", ["-c", DISPATCHER]);
    await c.start();
    const p = c.run(["sleep", "30"]);
    c.close();
    expect((await p).code).toBe(125);
    expect((await c.run(["true"])).code).toBe(125);
  });

  it("leaves nothing running when it closes: writer, watchers, commands; and nothing else is touched", async () => {
    const group = groupMembers;
    const bystander = spawn("sleep", ["30"]);
    const c = new ExecChannel("bash", ["-c", DISPATCHER]);
    await c.start();
    const pgid = c.pid!;
    const running = c.run(["sleep", "30"]);
    const watched = c.run(["bash", "-c", "while :; do echo x; sleep 0.1; done"], { onOutput: () => {} });
    await new Promise((r) => setTimeout(r, 500));
    expect(group(pgid).length).toBeGreaterThan(3); // the dispatcher, its writer, the commands, a watcher
    c.close();
    expect((await running).code).toBe(125);
    expect((await watched).code).toBe(125);
    await vi.waitFor(() => expect(group(pgid)).toEqual([]), { timeout: 5000, interval: 100 });
    expect(bystander.exitCode).toBeNull();
    bystander.kill();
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
  it.skipIf(!hasTimeout)("streams a shell command's output through the channel", async () => {
    const seen: string[] = [];
    const r = await rt.execShell(rt.containerName("c1"), "echo a; sleep 0.5; echo b >&2", { timeoutMs: 10_000, onOutput: (s, t) => seen.push(`${s}:${t}`) });
    expect(r).toMatchObject({ code: 0, stdout: "a\n", stderr: "b\n" });
    expect(seen[0]).toBe("stdout:a\n");
    expect(await calls()).toEqual(["bash", "wc"]); // still the one channel
  });

  it.skipIf(!hasTimeout)("reports a command that outlives its timeout as timed out", async () => {
    const r = await rt.execShell(rt.containerName("c1"), "sleep 30", { timeoutMs: 1000 });
    expect(r).toMatchObject({ timedOut: true });
  });
});

describe("Swan exiting with a channel open", () => {
  it("ends the channel's process group, the command it was running included", async () => {
    const pgid = Number(
      await runAndExit(`
        import { DISPATCHER, ExecChannel } from "HERE/exec-channel.ts";
        const ch = new ExecChannel("bash", ["-c", DISPATCHER]);
        await ch.start();
        void ch.run(["sleep", "30"]);
        void ch.run(["bash", "-c", "while :; do echo x; sleep 0.1; done"], { onOutput: () => {} });
        console.log(ch.pid);
        setTimeout(() => process.exit(0), 500);
      `),
    );
    expect(pgid).toBeGreaterThan(1);
    await vi.waitFor(() => expect(groupMembers(pgid)).toEqual([]), { timeout: 5000, interval: 100 });
  });
});
