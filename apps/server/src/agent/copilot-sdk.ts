import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { paths } from "../settings.js";
import { errMsg, exists, log } from "../util.js";

type CopilotSdk = typeof import("@github/copilot-sdk");

/**
 * What the Copilot SDK needs on this platform: written next to the server bundle by the build
 * (scripts/server-build.mjs), with the versions and integrity hashes from pnpm-lock.yaml.
 */
const ManifestSchema = z.object({
  platform: z.string().regex(/^[a-z0-9-]+$/),
  packages: z
    .array(
      z.object({
        name: z.string().regex(/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/),
        version: z.string().regex(/^[0-9A-Za-z.+-]+$/),
        integrity: z.string().regex(/^sha(256|384|512)-[A-Za-z0-9+/=]+$/),
      }),
    )
    .min(1),
});
export type CopilotManifest = z.infer<typeof ManifestSchema>;

const MANIFEST_FILE = "copilot-packages.json";
const DEFAULT_REGISTRY = "https://registry.npmjs.org/";

let loading: Promise<CopilotSdk> | null = null;

/**
 * The Copilot SDK, loaded on first use. Development installs have it in node_modules; the app and
 * the Linux package don't ship it (it brings a ~150 MB runtime), so it is downloaded once into
 * PH_HOME, checked against the hashes the build recorded.
 */
export function loadCopilotSdk(registry?: string): Promise<CopilotSdk> {
  loading ??= (async () => {
    try {
      return await import("@github/copilot-sdk");
    } catch (e) {
      if ((e as { code?: string }).code !== "ERR_MODULE_NOT_FOUND") throw e;
    }
    const here = path.dirname(fileURLToPath(import.meta.url));
    const manifestFile = path.join(here, MANIFEST_FILE);
    if (!(await exists(manifestFile))) throw new Error("this build of Swan has no Copilot support (no package list next to the server)");
    const manifest = ManifestSchema.parse(JSON.parse(await fs.readFile(manifestFile, "utf8")));
    const dir = await ensureCopilotPackages(manifest, registry ?? DEFAULT_REGISTRY, paths.copilotSdk);
    return (await import(pathToFileURL(path.join(dir, "node_modules", "@github", "copilot-sdk", "dist", "index.js")).href)) as CopilotSdk;
  })().catch((e) => {
    loading = null;
    throw e;
  });
  return loading;
}

/** Downloads and unpacks the manifest's packages into root/<key>/node_modules once; returns root/<key>. */
export async function ensureCopilotPackages(manifest: CopilotManifest, registry: string, root: string, fetchFn: typeof fetch = fetch): Promise<string> {
  const key = createHash("sha256").update(JSON.stringify(manifest)).digest("hex").slice(0, 16);
  const dir = path.join(root, `${manifest.platform}-${key}`);
  if (await exists(path.join(dir, ".complete"))) return dir;
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const tmp = await fs.mkdtemp(path.join(root, ".download-"));
  const base = registry.replace(/\/?$/, "/");
  log.info("copilot", `downloading the Copilot SDK and runtime for ${manifest.platform} (first use)`);
  try {
    for (const p of manifest.packages) {
      const url = `${base}${p.name}/-/${p.name.split("/").pop()}-${p.version}.tgz`;
      const res = await fetchFn(url);
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      const data = Buffer.from(await res.arrayBuffer());
      const [algo, want] = [p.integrity.slice(0, p.integrity.indexOf("-")), p.integrity.slice(p.integrity.indexOf("-") + 1)];
      if (createHash(algo!).update(data).digest("base64") !== want) throw new Error(`${p.name}@${p.version} from ${base} does not match the hash Swan was built with`);
      const file = path.join(tmp, "package.tgz");
      await fs.writeFile(file, data);
      const dest = path.join(tmp, "node_modules", ...p.name.split("/"));
      await fs.mkdir(dest, { recursive: true });
      await promisify(execFile)("tar", ["-xzf", file, "-C", dest, "--strip-components=1"]); // npm packs into package/
      await fs.rm(file);
    }
    await fs.writeFile(path.join(tmp, ".complete"), `${new Date().toISOString()}\n`);
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rename(tmp, dir);
    log.info("copilot", `Copilot SDK ready in ${dir}`);
    return dir;
  } catch (e) {
    await fs.rm(tmp, { recursive: true, force: true });
    throw new Error(`Could not download the Copilot runtime: ${errMsg(e)}. Swan needs ${base} once (config.yaml's mirrors.npm sets another registry).`);
  }
}
