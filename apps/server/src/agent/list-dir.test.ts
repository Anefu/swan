import { execSync, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { builtinTools, type ToolContext } from "./tools.js";

// list_dir runs `ls` wherever the conversation's commands run: GNU ls in the sandbox images, BSD ls
// in a workspace on a Mac. A stand-in `ls` of each kind goes first on PATH.
let dir: string;
let bin: { gnu: string; bsd: string };
beforeAll(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "list-dir-")));
  await fs.mkdir(path.join(dir, "tree", "sub"), { recursive: true });
  await fs.writeFile(path.join(dir, "tree", "a.txt"), "x");
  const real = execSync("command -v ls", { encoding: "utf8", shell: "/bin/sh" }).trim();
  bin = { gnu: path.join(dir, "gnu"), bsd: path.join(dir, "bsd") };
  for (const [kind, b] of Object.entries(bin)) {
    await fs.mkdir(b);
    // GNU: knows the flag and drops it before calling the real ls (which may be BSD here). BSD: refuses it, as BSD ls does.
    const body =
      kind === "gnu"
        ? `#!/bin/sh\necho "$@" >> "${b}/args"\nfor a; do shift; [ "$a" = --group-directories-first ] || set -- "$@" "$a"; done\nexec ${real} "$@"\n`
        : `#!/bin/sh\necho "$@" >> "${b}/args"\nfor a; do case "$a" in --group-directories-first) echo "ls: unrecognized option \\\`--group-directories-first'" >&2; exit 1;; esac; done\nexec ${real} "$@"\n`;
    await fs.writeFile(path.join(b, "ls"), body, { mode: 0o755 });
  }
});
afterAll(() => fs.rm(dir, { recursive: true, force: true }));

function ctx(pathDir: string): ToolContext {
  const runtime = {
    exec: (_c: string, argv: string[]) =>
      new Promise((resolve) => {
        const child = spawn(argv[0]!, argv.slice(1), { env: { ...process.env, PATH: `${pathDir}:${process.env.PATH}` } });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c) => (stdout += c));
        child.stderr.on("data", (c) => (stderr += c));
        child.on("close", (code) => resolve({ code, stdout, stderr, timedOut: false, truncated: false }));
      }),
  };
  return { runtime, container: "c", workdir: dir, signal: new AbortController().signal, outputLimit: 10_000 } as unknown as ToolContext;
}

const listDir = builtinTools().find((t) => t.name === "list_dir")!;

describe("list_dir", () => {
  it("lists folders first with GNU ls", async () => {
    const out = await listDir.run({ path: "tree" }, ctx(bin.gnu));
    expect(out.isError).toBeFalsy();
    expect(out.text).toMatch(/sub/);
    expect(out.text).toMatch(/a\.txt/);
    expect(await fs.readFile(path.join(bin.gnu, "args"), "utf8")).toContain(`-la --group-directories-first -- ${dir}/tree`);
  });

  it("lists with BSD ls, which has no such flag", async () => {
    const out = await listDir.run({ path: "tree" }, ctx(bin.bsd));
    expect(out.isError).toBeFalsy();
    expect(out.text).toMatch(/sub/);
    expect(out.text).toMatch(/a\.txt/);
    expect(out.text).not.toMatch(/unrecognized/);
    expect(await fs.readFile(path.join(bin.bsd, "args"), "utf8")).toContain(`-la -- ${dir}/tree`);
  });

  it("reports a folder that isn't there, with either ls", async () => {
    for (const b of [bin.gnu, bin.bsd]) {
      const out = await listDir.run({ path: "missing" }, ctx(b));
      expect(out.isError).toBe(true);
      expect(out.text).toMatch(/No such file or directory/);
    }
  });

  it("lists with this machine's own ls", async () => {
    const out = await listDir.run({}, ctx("/nonexistent"));
    expect(out).toMatchObject({ isError: false });
    expect(out.text).toMatch(/tree/);
  });
});
