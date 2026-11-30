import { spawn, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Pids in process group `pgid` (ps works the same on macOS and Linux with these flags). */
export function groupMembers(pgid: number): number[] {
  return spawnSync("ps", ["-A", "-o", "pid=", "-o", "pgid="], { encoding: "utf8" })
    .stdout.split("\n")
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter(([pid, g]) => pid && g === pgid)
    .map(([pid]) => pid!);
}

/**
 * Runs `body` (a module importing from this folder through `HERE`) as a separate Node process, like
 * Swan exiting while a command runs. Resolves with the first line it prints, once it has exited.
 */
export async function runAndExit(body: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "swan-exit-"));
  const file = path.join(dir, "child.mts");
  await fs.writeFile(file, body.replaceAll("HERE", path.dirname(new URL(import.meta.url).pathname)));
  const tsx = new URL("../../node_modules/.bin/tsx", import.meta.url).pathname;
  const child = spawn(tsx, [file], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (c: Buffer) => (out += c.toString()));
  await new Promise((r) => child.on("exit", r));
  await fs.rm(dir, { recursive: true, force: true });
  return out.split("\n")[0]!.trim();
}
