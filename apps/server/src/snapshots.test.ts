import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { FolderMount } from "@ph/shared";
import { diffLines, revertHunk, splitLines } from "./linediff.js";
import { ChangedSinceError, SnapshotStore, toHost, toSandbox, walkFiles } from "./snapshots.js";

let n = 0;
async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "snap-"));
  const work = path.join(dir, "work");
  await fs.mkdir(work);
  const store = new SnapshotStore(() => path.join(dir, "store"));
  const folders: FolderMount[] = [{ hostPath: work, mountPath: "/workspace/work", mode: "rw" }];
  return { dir, work, store, folders, sid: `s${process.pid}x${++n}` };
}

describe("line diff", () => {
  it("finds the changed lines with context and puts a hunk back exactly", () => {
    const a = splitLines("1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n");
    const b = splitLines("1\nTWO\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\nfourteen\n15\nnew\n");
    const hunks = diffLines(a, b);
    expect(hunks).toHaveLength(2);
    expect(hunks[0]!.lines.filter((l) => l.kind !== "ctx")).toEqual([
      { kind: "del", old: 2, text: "2" },
      { kind: "add", new: 2, text: "TWO" },
    ]);
    // Undoing only the second hunk keeps the first.
    expect(revertHunk(a, b, hunks[1]!).join("\n")).toBe("1\nTWO\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n");
    expect(revertHunk(a, b, hunks[0]!).join("\n")).toBe("1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\nfourteen\n15\nnew\n");
  });

  it("joins changes that are close together", () => {
    const a = splitLines("a\nb\nc\nd\ne");
    const b = splitLines("A\nb\nc\nd\nE");
    expect(diffLines(a, b)).toHaveLength(1);
  });
});

describe("a walk", () => {
  it("leaves out goals' checkouts, but not a project's playbooks or another folder called goals", async () => {
    const { work } = await setup();
    for (const f of [".swan/goals/proj-1/a.ts", ".swan/playbooks/p.ts", "src/goals/b.ts"]) {
      await fs.mkdir(path.join(work, path.dirname(f)), { recursive: true });
      await fs.writeFile(path.join(work, f), "x");
    }
    expect([...(await walkFiles([work], 100)).files.keys()].map((f) => path.relative(work, f)).sort()).toEqual([".swan/playbooks/p.ts", "src/goals/b.ts"]);
  });
});

describe("paths", () => {
  it("maps between the sandbox and this machine, writable folders only", () => {
    const folders: FolderMount[] = [
      { hostPath: "/Users/me/api", mountPath: "/workspace/api", mode: "rw" },
      { hostPath: "/Users/me/docs", mountPath: "/workspace/docs", mode: "ro" },
    ];
    expect(toHost("/workspace/api/src/x.ts", folders)).toBe("/Users/me/api/src/x.ts");
    expect(toHost("/workspace/docs/a.md", folders)).toBeNull();
    expect(toHost("/workspace/apis/x", folders)).toBeNull();
    expect(toHost("/workspace/api/../docs/a.md", folders)).toBeNull();
    expect(toSandbox("/Users/me/api/src/x.ts", folders)).toBe("/workspace/api/src/x.ts");
  });
});

describe("file history", () => {
  it("keeps a copy before a file tool's first write, shows the change and undoes it", async () => {
    const { work, store, folders, sid } = await setup();
    const file = path.join(work, "pool.ts");
    await fs.writeFile(file, "size: 5\ntimeout: 30\n");
    await store.beforeWrite(sid, "m1", file);
    await fs.writeFile(file, "size: 10\ntimeout: 30\n");
    await store.beforeWrite(sid, "m1", file); // a second write keeps the first copy
    await fs.writeFile(file, "size: 10\ntimeout: 5\n");

    const c = await store.changes(sid, "turn", folders);
    expect(c.files).toHaveLength(1);
    const f = c.files[0]!;
    expect(f).toMatchObject({ path: "/workspace/work/pool.ts", status: "modified", additions: 2, deletions: 2, restorable: true });

    await store.undo(sid, file, f.path, f.hash, "turn");
    expect(await fs.readFile(file, "utf8")).toBe("size: 5\ntimeout: 30\n");
    expect((await store.changes(sid, "turn", folders)).files).toHaveLength(0);
  });

  it("refuses an undo after the file changed outside, and leaves the file alone", async () => {
    const { work, store, folders, sid } = await setup();
    const file = path.join(work, "a.txt");
    await fs.writeFile(file, "one\n");
    await store.beforeWrite(sid, "m1", file);
    await fs.writeFile(file, "two\n");
    const shown = (await store.changes(sid, "turn", folders)).files[0]!;
    await fs.writeFile(file, "two, and my own edit\n"); // the user edits after looking
    await expect(store.undo(sid, file, shown.path, shown.hash, "turn")).rejects.toBeInstanceOf(ChangedSinceError);
    expect(await fs.readFile(file, "utf8")).toBe("two, and my own edit\n");
  });

  it("undoes one hunk and keeps another", async () => {
    const { work, store, folders, sid } = await setup();
    const file = path.join(work, "b.txt");
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    await fs.writeFile(file, lines.join("\n") + "\n");
    await store.beforeWrite(sid, "m1", file);
    const next = [...lines];
    next[1] = "CHANGED 2";
    next[17] = "CHANGED 18";
    await fs.writeFile(file, next.join("\n") + "\n");
    let f = (await store.changes(sid, "turn", folders)).files[0]!;
    expect(f.hunks).toHaveLength(2);
    await store.keep(sid, f.path, file, 0, "turn");
    f = (await store.changes(sid, "turn", folders)).files[0]!;
    expect(f.hunks.map((h) => h.kept)).toEqual([true, false]);
    await store.undo(sid, file, f.path, f.hash, "turn", 1);
    expect(await fs.readFile(file, "utf8")).toContain("CHANGED 2\n");
    expect(await fs.readFile(file, "utf8")).toContain("line 18\n");
  });

  it("removes a file the agent created when its creation is undone", async () => {
    const { work, store, folders, sid } = await setup();
    const file = path.join(work, "new.txt");
    await store.beforeWrite(sid, "m1", file);
    await fs.writeFile(file, "hello\n");
    const f = (await store.changes(sid, "conversation", folders)).files[0]!;
    expect(f.status).toBe("added");
    await store.undo(sid, file, f.path, f.hash, "conversation");
    await expect(fs.access(file)).rejects.toThrow();
  });

  it("sees what a command changed, created and deleted, and rewinds files to before a message", async () => {
    const { work, store, folders, sid } = await setup();
    const kept = path.join(work, "kept.txt");
    const edited = path.join(work, "edited.txt");
    const removed = path.join(work, "removed.txt");
    await fs.writeFile(kept, "same\n");
    await fs.writeFile(edited, "before\n");
    await fs.writeFile(removed, "bye\n");
    await fs.mkdir(path.join(work, "node_modules"));
    await fs.writeFile(path.join(work, "node_modules", "x.js"), "ignored\n");

    await store.beforeCommand(sid, "m1", [work]);
    // The command:
    await new Promise((r) => setTimeout(r, 5));
    await fs.writeFile(edited, "after\n");
    await fs.rm(removed);
    await fs.writeFile(path.join(work, "created.txt"), "new\n");
    await store.afterCommand(sid);
    await store.endTurn(sid);

    const c = await store.changes(sid, "conversation", folders);
    expect(c.commands).toBe(1);
    expect(c.files.map((f) => [path.basename(f.path), f.status])).toEqual([
      ["created.txt", "added"],
      ["edited.txt", expect.any(String)],
      ["removed.txt", "deleted"],
    ]);
    // Cloned (copy-on-write) where the disk can, copied (small files) where it can't: either way it can go back.
    expect(c.files.every((f) => f.restorable)).toBe(true);

    const info = await store.after(sid, "m1", []);
    expect(info).toMatchObject({ files: 3, commands: 1 });

    const r = await store.restore(sid, "m1");
    await expect(fs.access(path.join(work, "created.txt"))).rejects.toThrow();
    expect(r.lost).toEqual([]);
    expect(await fs.readFile(edited, "utf8")).toBe("before\n");
    expect(await fs.readFile(removed, "utf8")).toBe("bye\n");
    expect(await fs.readFile(kept, "utf8")).toBe("same\n");
  });

  it("rewinds across messages to each file's earliest copy, and forgets dropped checkpoints", async () => {
    const { work, store, folders, sid } = await setup();
    const file = path.join(work, "c.txt");
    await fs.writeFile(file, "v1\n");
    await store.beforeWrite(sid, "m1", file);
    await fs.writeFile(file, "v2\n");
    await store.beforeWrite(sid, "m2", file);
    await fs.writeFile(file, "v3\n");
    expect((await store.changes(sid, "turn", folders)).files[0]!.hunks[0]!.lines.filter((l) => l.kind === "del")[0]!.text).toBe("v2");
    await store.restore(sid, "m2");
    expect(await fs.readFile(file, "utf8")).toBe("v2\n");
    await store.dropFrom(sid, ["m2"]);
    expect((await store.checkpoints(sid)).map((c) => c.id)).toEqual(["m1"]);
    await store.restore(sid, "m1");
    expect(await fs.readFile(file, "utf8")).toBe("v1\n");
  });

  it("keeps files edited after the agent's last turn unless told to overwrite them", async () => {
    const { work, store, sid } = await setup();
    const mine = path.join(work, "mine.txt");
    const theirs = path.join(work, "theirs.txt");
    await fs.writeFile(mine, "v1\n");
    await fs.writeFile(theirs, "v1\n");
    await store.beforeWrite(sid, "m1", mine);
    await store.beforeWrite(sid, "m1", theirs);
    await fs.writeFile(mine, "agent\n");
    await fs.writeFile(theirs, "agent\n");
    await store.endTurn(sid); // the agent left both as "agent"
    await fs.writeFile(mine, "my edit\n"); // the user changes one afterwards

    expect(await store.editedSince(sid, "m1")).toEqual([mine]);
    const r = await store.restore(sid, "m1", new Set(await store.editedSince(sid, "m1")));
    expect(r).toMatchObject({ restored: [theirs], skipped: [mine] });
    expect(await fs.readFile(mine, "utf8")).toBe("my edit\n");
    expect(await fs.readFile(theirs, "utf8")).toBe("v1\n");

    // Told to overwrite: the edit goes too, and a restored file is not "edited" afterwards.
    await store.restore(sid, "m1");
    expect(await fs.readFile(mine, "utf8")).toBe("v1\n");
    expect(await store.editedSince(sid, "m1")).toEqual([]);
  });

  it("doesn't report a file as edited when it has no note or is already as it was", async () => {
    const { work, store, sid } = await setup();
    const f = path.join(work, "f.txt");
    await fs.writeFile(f, "v1\n");
    await store.beforeWrite(sid, "m1", f);
    await fs.writeFile(f, "agent\n");
    expect(await store.editedSince(sid, "m1")).toEqual([]); // no turn ended yet: no note
    await store.endTurn(sid);
    await fs.writeFile(f, "v1\n"); // the user put it back by hand
    expect(await store.editedSince(sid, "m1")).toEqual([]);
  });

  it("copies the kept checkpoints into a fork, and removes everything with the conversation", async () => {
    const { work, store, sid, dir } = await setup();
    const file = path.join(work, "d.txt");
    await fs.writeFile(file, "x\n");
    await store.beforeWrite(sid, "m1", file);
    await store.beforeWrite(sid, "m2", path.join(work, "e.txt"));
    await store.copySession(sid, `${sid}f`, (id) => id === "m1");
    expect((await store.checkpoints(`${sid}f`)).map((c) => c.id)).toEqual(["m1"]);
    await store.removeSession(sid);
    await expect(fs.access(path.join(dir, "store", sid))).rejects.toThrow();
    expect((await store.checkpoints(`${sid}f`))[0]!.files[0]!.before).toBe("saved");
  });
});
