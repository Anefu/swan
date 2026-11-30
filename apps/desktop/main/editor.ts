import path from "node:path";

/** Editors a file in the Changes pane can open in. "text" is the Mac's default text editor. */
export const EDITORS = ["text", "vscode", "cursor", "zed"] as const;
export type Editor = (typeof EDITORS)[number];

export function isEditor(v: unknown): v is Editor {
  return typeof v === "string" && (EDITORS as readonly string[]).includes(v);
}

/**
 * How to open a file: a URL the editor handles (with the line), or `open` arguments. Always an
 * editor, never the file's default app, so a script or app the agent wrote is never run.
 */
export function editorCommand(editor: Editor, file: string, line?: number): { url: string } | { args: string[] } {
  const at = line && Number.isInteger(line) && line > 0 ? `:${line}` : "";
  const uri = encodeURI(file).replace(/#/g, "%23").replace(/\?/g, "%3F");
  if (editor === "vscode") return { url: `vscode://file${uri}${at}` };
  if (editor === "cursor") return { url: `cursor://file${uri}${at}` };
  if (editor === "zed") return { args: ["-a", "Zed", "--", file] };
  return { args: ["-t", "--", file] };
}

/** Paths the page may ask to open: absolute, normalised, without NUL. */
export function cleanPaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p): p is string => typeof p === "string" && p.length > 0 && p.length < 4096 && !p.includes("\0") && path.isAbsolute(p))
    .map((p) => path.normalize(p))
    .slice(0, 16);
}
