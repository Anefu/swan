// The Linux package's bin/swan-server, with a script in place of Node: background start, restarts and the log.
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let root: string;
let home: string;
const script = path.resolve(import.meta.dirname, "../scripts/swan-server.sh");

/** `node`: what stands in for the server. It gets its arguments and PH_HOME. */
async function install(node: string) {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "swan-launcher-"));
  home = path.join(root, "home");
  await fs.mkdir(path.join(root, "bin"));
  await fs.writeFile(path.join(root, "bin", "swan-server"), (await fs.readFile(script, "utf8")).replaceAll("__VERSION__", "1.2.3"), { mode: 0o755 });
  await fs.writeFile(path.join(root, "node"), `#!/bin/sh\n${node}\n`, { mode: 0o755 });
}
const swan = (...args: string[]) =>
  new Promise<{ code: number; out: string }>((res) =>
    execFile(path.join(root, "bin", "swan-server"), args, { env: { PATH: process.env.PATH, HOME: root, PH_HOME: home, SWAN_LOG_CHECK: "0.1", SWAN_LOG_MAX: "2000" }, timeout: 20_000 }, (e, stdout, stderr) => res({ code: e ? (typeof e.code === "number" ? e.code : -1) : 0, out: stdout + stderr })),
  );
const log = () => fs.readFile(path.join(home, "server.log"), "utf8");
const SERVES = 'echo "up $SWAN_VERSION $$"; trap "echo bye; exit 0" TERM; while :; do sleep 0.1; done';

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
    await install("exit 3");
    const r = await swan("start");
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/another Swan server already uses/);
  }, 40_000);

  it("keeps the log small while the server runs", async () => {
    await install('trap "exit 0" TERM; while :; do echo "a line of the log that goes on"; sleep 0.01; done');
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
