import type { FolderMount } from "@ph/shared";

const norm = (p: string) => {
  const out: string[] = [];
  for (const part of p.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return `/${out.join("/")}`;
};

/** The persona folder holding a sandbox path, and the path on the Mac. */
function toHost(sandboxPath: string, folders: FolderMount[]): string | null {
  const p = norm(sandboxPath);
  let best: FolderMount | null = null;
  for (const f of folders) {
    const m = norm(f.mountPath);
    if ((p === m || p.startsWith(`${m}/`)) && (!best || m.length > norm(best.mountPath).length)) best = f;
  }
  if (!best) return null;
  const rest = p.slice(norm(best.mountPath).length);
  return `${best.hostPath.replace(/\/+$/, "")}${rest}`;
}

/**
 * Where a file in a diff may be on the Mac, most likely first. Diff paths are relative to where the
 * command ran or, for git, to the repository above it, so each folder from there up to its persona
 * folder is a candidate; the app opens the first that exists. Only files inside the persona's folders.
 */
export function hostCandidates(file: string, cwd: string | undefined, folders: FolderMount[]): string[] {
  const out: string[] = [];
  const add = (sandboxPath: string) => {
    const h = toHost(sandboxPath, folders);
    if (h && !out.includes(h)) out.push(h);
  };
  if (file.startsWith("/")) add(file);
  else {
    const start = norm(cwd ?? "/workspace");
    for (let dir = start; ; dir = norm(`${dir}/..`)) {
      if (!toHost(dir, folders)) break;
      add(`${dir}/${file}`);
      if (dir === "/") break;
    }
    // No cwd recorded (an older diff): try each folder's root.
    if (!cwd) for (const f of folders) add(`${f.mountPath}/${file}`);
  }
  return out;
}
