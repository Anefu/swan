// Deleted conversations wait here for 30 days, so a delete can be undone. Their attachments and
// diffs stay where they are until the conversation is purged.
import fs from "node:fs/promises";
import path from "node:path";
import { paths } from "../settings.js";
import { errMsg, log } from "../util.js";

export const TRASH_DAYS = 30;
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

export function trashFile(id: string) {
  if (!SAFE_ID.test(id)) throw new Error(`bad conversation id ${JSON.stringify(id)}`);
  return path.join(paths.trash, `${id}.json`);
}

/** The folder beside a saved conversation: its transcript and earlier contexts (since 0.7.5). */
const folderOf = (file: string) => file.replace(/\.json$/, "");

/** Moves a file and, if it has one, the folder beside it. */
async function moveWithFolder(from: string, to: string) {
  try {
    await fs.rename(folderOf(from), folderOf(to));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  await fs.rename(from, to);
}

/** Back from the trash, with its folder. */
export async function restoreFromTrash(id: string, to: string) {
  await moveWithFolder(trashFile(id), to);
}

/** Moves a conversation's saved file into the trash; its modification time is when it was deleted. */
export async function moveToTrash(file: string, id: string) {
  await fs.mkdir(paths.trash, { recursive: true, mode: 0o700 });
  const dest = trashFile(id);
  await moveWithFolder(file, dest);
  const now = new Date();
  await fs.utimes(dest, now, now);
}

export async function inTrash(id: string) {
  try {
    await fs.access(trashFile(id));
    return true;
  } catch {
    return false;
  }
}

/** Ids of conversations deleted more than TRASH_DAYS ago; their files are removed, the rest is the caller's. */
export async function purgeTrash(now = Date.now()): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(paths.trash);
  } catch {
    return [];
  }
  const purged: string[] = [];
  for (const f of names) {
    if (!f.endsWith(".json")) continue;
    const file = path.join(paths.trash, f);
    try {
      const st = await fs.stat(file);
      if (now - st.mtimeMs < TRASH_DAYS * 86_400_000) continue;
      await fs.rm(file);
      await fs.rm(folderOf(file), { recursive: true, force: true });
      purged.push(f.slice(0, -5));
    } catch (e) {
      log.warn("trash", `${f}: ${errMsg(e)}`);
    }
  }
  return purged;
}
