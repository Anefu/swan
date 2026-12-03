// The Linux package's bin/swan-server, with a script in place of Node: background start, restarts and the log.
import { execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let root: string;
let home: string;
const script = path.resolve(__dirname, "../scripts/swan-server.sh");

/** `node`: what stands in for the server. It gets its arguments and PH_HOME. */
async function install(node: string) {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "swan-launcher-"));
  home = path.join(root, "home");
  await fs.mkdir(path.join(root, "bin"));
  await fs.writeFile(path.join(root, "bin", "swan-server"), (await fs.readFile(script, "utf8")).replaceAll("__VERSION__", "1.2.3"), { mode: 0o755 });
  // A shell stays what it was started as, so ps shows "… server/index.mjs" as for the real one.
  await fs.writeFile(path.join(root, "node"), `#!/bin/sh\n${node}\n`, { mode: 0o755 });
}
const env = (more: Record<string, string> = {}) => ({ PATH: process.env.PATH, HOME: root, PH_HOME: home, SWAN_LOG_CHECK: "0.1", SWAN_LOG_MAX: "2000", ...more });
const swan = (...args: string[]) => run(args);
const run = (args: string[], more?: Record<string, string>) =>
  new Promise<{ code: number; out: string }>((res) =>
    execFile(path.join(root, "bin", "swan-server"), args, { env: env(more), timeout: 20_000 }, (e, stdout, stderr) => res({ code: e ? (typeof e.code === "number" ? e.code : -1) : 0, out: stdout + stderr })),
  );
const log = () => fs.readFile(path.join(home, "server.log"), "utf8");
// As the real server: a record of itself with its port, and exit code 3 when another one has the folder.
const CLAIMS = 'f="$PH_HOME/server.json"; old=$(sed -n \'s/.*"pid": \\([0-9]*\\).*/\\1/p\' "$f" 2>/dev/null); if [ -n "$old" ] && kill -0 "$old" 2>/dev/null; then exit 3; fi; rm -f "$f"; (set -C; printf \'{\\n  "pid": %s,\\n  "port": 4317\\n}\\n\' "$$" > "$f") 2>/dev/null || exit 3;';
const SERVES = `${CLAIMS} echo "up $SWAN_VERSION $$"; trap 'echo bye; rm -f "$f"; exit 0' TERM; while :; do sleep 0.1; done`;

beforeEach(() => install(SERVES));
afterEach(async () => {
  await swan("stop");
  await fs.rm(root, { recursive: true, force: true });
});

describe("swan-server", () => {
  it("starts once in the background, says so, and stops the server in an orderly way", async () => {
    expect((await swan("status")).code).toBe(1);
    expect((await swan("start")).out).toMatch(/running in the background/);
    expect((await swan("start")).out).toMatch(/already running/);
    expect((await swan("status")).code).toBe(0);
    expect((await log()).match(/up 1\.2\.3/g)).toHaveLength(1);
    expect((await swan("stop")).out).toMatch(/Stopped/);
    expect(await log()).toMatch(/bye/);
    expect((await swan("status")).code).toBe(1);
  }, 30_000);

  it("starts again after a crash", async () => {
    await swan("start");
    const pid = Number(/up 1\.2\.3 (\d+)/.exec(await log())![1]);
    process.kill(pid, "SIGKILL");
    await vi.waitFor(async () => expect((await log()).match(/up 1\.2\.3/g)).toHaveLength(2), { timeout: 8000, interval: 100 });
    expect(await log()).toMatch(/exit code 137: starting it again/);
  }, 30_000);

  it("gives up when it can't stay up, and when another server has the folder", async () => {
    await install("echo broken; exit 1");
    await swan("start");
    await vi.waitFor(async () => expect(await log()).toMatch(/giving up/), { timeout: 12_000, interval: 200 });
    expect((await swan("status")).code).toBe(1);
  }, 40_000);

  it("says so when it didn't stay up, with the launcher's own pace", async () => {
    await install("echo broken; exit 3");
    const r = await run(["start"], { SWAN_LOG_CHECK: "2" });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/didn't stay up[\s\S]*another Swan server already uses/);
  }, 30_000);

  it("takes over a server that was started in a terminal", async () => {
    await fs.mkdir(home);
    const own = spawn(path.join(root, "bin", "swan-server"), [], { env: env(), stdio: "ignore" });
    const ended = new Promise((res) => own.on("exit", res));
    await vi.waitFor(async () => expect((await swan("status")).out).toMatch(/not in the background/), { timeout: 5000 });
    expect(await swan("start")).toMatchObject({ code: 0, out: expect.stringMatching(/already running \(pid \d+\), but not in the background/) });
    expect((await swan("restart")).out).toMatch(/Stopped[\s\S]*running in the background/);
    await ended;
    expect((await swan("status")).out).toMatch(/runs in the background/);
  }, 30_000);

  it("can still be stopped after two were started at once", async () => {
    const both = await Promise.all([run(["start"], { SWAN_LOG_CHECK: "0.5" }), run(["start"], { SWAN_LOG_CHECK: "0.5" })]);
    expect(both.map((r) => r.code)).toEqual([0, 0]);
    await new Promise((r) => setTimeout(r, 1500));
    expect((await swan("status")).out).toMatch(/runs in the background/);
    expect((await swan("stop")).out).toMatch(/Stopped/);
    expect((await swan("status")).code).toBe(1);
  }, 30_000);

  it("keeps the log small while the server runs", async () => {
    await install(CLAIMS + ' trap "exit 0" TERM; while :; do echo "a line of the log that goes on"; sleep 0.01; done');
    await swan("start");
    await vi.waitFor(async () => expect((await fs.stat(path.join(home, "server.log.1"))).size).toBeGreaterThan(2000), { timeout: 8000 });
    expect((await fs.stat(path.join(home, "server.log"))).size).toBeLessThan(20_000);
  }, 30_000);

  it("runs in the foreground and passes other commands on", async () => {
    await install('echo "$@"');
    expect((await swan()).out).toBe(`${root}/server/index.mjs\n`.replace(root, await fs.realpath(root)));
    expect((await swan("playbook", "test", "x.ts")).out).toMatch(/index\.mjs playbook test x\.ts\n$/);
  });
});
