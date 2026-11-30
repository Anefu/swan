import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type CopilotManifest, ensureCopilotPackages } from "./copilot-sdk.js";

let dir: string;
const tarballs = new Map<string, Buffer>();
const integrity = (b: Buffer) => `sha512-${createHash("sha512").update(b).digest("base64")}`;

/** A package tarball as npm packs it: files under package/. */
async function pack(name: string, files: Record<string, string>): Promise<Buffer> {
  const src = await fs.mkdtemp(path.join(dir, "src-"));
  for (const [f, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(src, "package", f)), { recursive: true });
    await fs.writeFile(path.join(src, "package", f), text);
  }
  const file = path.join(src, "p.tgz");
  execFileSync("tar", ["-czf", file, "-C", src, "package"]);
  const b = await fs.readFile(file);
  tarballs.set(`https://registry.test/${name}/-/${name.split("/").pop()}-1.0.0.tgz`, b);
  return b;
}

let manifest: CopilotManifest;
let fetched: string[] = [];
const fakeFetch = (async (url: string) => {
  fetched.push(url);
  const b = tarballs.get(url);
  return b ? new Response(new Uint8Array(b)) : new Response("missing", { status: 404 });
}) as typeof fetch;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-sdk-"));
  const sdk = await pack("@github/copilot-sdk", { "package.json": '{"name":"@github/copilot-sdk"}', "dist/index.js": "export const x = 1;\n" });
  const runtime = await pack("@github/copilot-sdk-test-arch", { "prebuilds/copilot-runtime": "binary" });
  manifest = {
    platform: "test-arch",
    packages: [
      { name: "@github/copilot-sdk", version: "1.0.0", integrity: integrity(sdk) },
      { name: "@github/copilot-sdk-test-arch", version: "1.0.0", integrity: integrity(runtime) },
    ],
  };
});
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("ensureCopilotPackages", () => {
  it("downloads and unpacks the packages once, as node_modules", async () => {
    const root = path.join(dir, "root");
    const out = await ensureCopilotPackages(manifest, "https://registry.test", root, fakeFetch);
    expect(await fs.readFile(path.join(out, "node_modules", "@github", "copilot-sdk", "dist", "index.js"), "utf8")).toContain("export const x");
    expect(await fs.readFile(path.join(out, "node_modules", "@github", "copilot-sdk-test-arch", "prebuilds", "copilot-runtime"), "utf8")).toBe("binary");
    expect(fetched).toHaveLength(2);
    fetched = [];
    expect(await ensureCopilotPackages(manifest, "https://registry.test/", root, fakeFetch)).toBe(out);
    expect(fetched).toHaveLength(0);
  });

  it("refuses a package whose hash differs from the build's, and leaves nothing behind", async () => {
    const root = path.join(dir, "bad");
    const bad = { ...manifest, packages: [{ ...manifest.packages[0]!, integrity: integrity(Buffer.from("something else")) }] };
    await expect(ensureCopilotPackages(bad, "https://registry.test", root, fakeFetch)).rejects.toThrow(/does not match the hash/);
    expect(await fs.readdir(root)).toEqual([]);
  });

  it("says which registry it needs when a download fails", async () => {
    const missing = { ...manifest, packages: [{ name: "nope", version: "1.0.0", integrity: manifest.packages[0]!.integrity }] };
    await expect(ensureCopilotPackages(missing, "https://registry.test", path.join(dir, "missing"), fakeFetch)).rejects.toThrow(/HTTP 404.*registry\.test.*mirrors\.npm/);
  });
});
