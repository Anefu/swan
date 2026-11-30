import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The main process as one CommonJS file (what Electron loads without extra setup). */
export function buildMain() {
  return esbuild.build({
    entryPoints: { main: path.join(desktop, "main", "main.ts"), preload: path.join(desktop, "main", "preload.ts") },
    outdir: path.join(desktop, "dist"),
    outExtension: { ".js": ".cjs" },
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron"],
    logLevel: "warning",
  });
}
