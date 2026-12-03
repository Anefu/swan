import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MENTION_INLINE_BYTES, fuzzyFilter, fuzzyScore, type FolderMount, type SessionSummary } from "@ph/shared";
import { shadowedRules } from "./agent/permissions.js";
import { MentionIndex, resolveMentions } from "./mentions.js";

async function tree() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mention-"));
  const api = path.join(dir, "payments-api");
  await fs.mkdir(path.join(api, "config"), { recursive: true });
  await fs.mkdir(path.join(api, "helm"), { recursive: true });
  await fs.mkdir(path.join(api, "node_modules", "pay"), { recursive: true });
  await fs.mkdir(path.join(api, ".git"), { recursive: true });
  await fs.writeFile(path.join(api, "config", "pool.ts"), "export const pool = { size: 10 };\n");
  await fs.writeFile(path.join(api, "helm", "values.yaml"), "pool: 10\n");
  await fs.writeFile(path.join(api, "node_modules", "pay", "index.js"), "x");
  await fs.writeFile(path.join(api, ".git", "payload"), "x");
  await fs.mkdir(path.join(api, ".swan", "goals", "proj-1"), { recursive: true });
  await fs.writeFile(path.join(api, ".swan", "goals", "proj-1", "payout.ts"), "x");
  await fs.writeFile(path.join(api, "big.log"), "x".repeat(MENTION_INLINE_BYTES + 1));
  await fs.writeFile(path.join(api, "image.bin"), Buffer.from([0, 1, 2, 3]));
  const folders: FolderMount[] = [{ hostPath: api, mountPath: "/workspace/payments-api", mode: "ro" }];
  return { folders };
}

describe("fuzzy search", () => {
  it("matches characters in order, best in the name and at word starts", () => {
    expect(fuzzyScore("xyz", "payments")).toBeNull();
    expect(fuzzyScore("pool", "payments-api/config/pool.ts")!.score).toBeGreaterThan(fuzzyScore("pool", "pool-old/config/readme.md")!.score);
    expect(fuzzyScore("pcp", "payments-api/config/pool.ts")).not.toBeNull();
    const order = fuzzyFilter("dep", ["Crash loop after deploy", "Deploy 1.4.2 to cluster X", "Edit profile"], (s) => s).map((r) => r.item);
    expect(order).toEqual(["Deploy 1.4.2 to cluster X", "Crash loop after deploy"]);
  });
});

describe("@-mentions", () => {
  it("suggests files and folders of the persona's folders, skipping .git and node_modules, and conversations", async () => {
    const { folders } = await tree();
    const convs = [{ id: "s1", title: "Payments pool size alerts", updatedAt: "2026-11-20" }] as SessionSummary[];
    const c = await new MentionIndex().candidates("p", folders, "pay", convs);
    const labels = c.map((x) => `${x.kind}:${x.label}`);
    expect(labels).toContain("folder:payments-api/");
    expect(labels).toContain("conversation:Payments pool size alerts");
    expect(labels.some((l) => l.includes("node_modules") || l.includes(".git"))).toBe(false);
    const pool = await new MentionIndex().candidates("p", folders, "pool.ts", []);
    expect(pool[0]).toMatchObject({ kind: "file", path: "/workspace/payments-api/config/pool.ts" });
  });

  it("is fast for a large tree", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mention-big-"));
    for (let d = 0; d < 40; d++) {
      await fs.mkdir(path.join(dir, `pkg${d}`, "src"), { recursive: true });
      await Promise.all(Array.from({ length: 100 }, (_, f) => fs.writeFile(path.join(dir, `pkg${d}`, "src", `file${f}.ts`), "")));
    }
    const idx = new MentionIndex();
    const folders: FolderMount[] = [{ hostPath: dir, mountPath: "/workspace/big", mode: "rw" }];
    await idx.candidates("big", folders, "x", []);
    const t = performance.now();
    const c = await idx.candidates("big", folders, "pkg3srcfile42", []);
    expect(performance.now() - t).toBeLessThan(250);
    expect(c[0]!.path).toBe("/workspace/big/pkg3/src/file42.ts");
  });

  it("sends a small text file with its contents, a large or binary one as its path, and a conversation as a reference", async () => {
    const { folders } = await tree();
    const text = await resolveMentions(
      [
        { kind: "file", path: "/workspace/payments-api/config/pool.ts", label: "pool.ts" },
        { kind: "file", path: "/workspace/payments-api/big.log", label: "big.log" },
        { kind: "file", path: "/workspace/payments-api/image.bin", label: "image.bin" },
        { kind: "folder", path: "/workspace/payments-api/helm", label: "helm/" },
        { kind: "conversation", id: "s1", label: "Pool alerts" },
      ],
      folders,
    );
    expect(text).toContain('<file path="/workspace/payments-api/config/pool.ts">\nexport const pool = { size: 10 };');
    expect(text).toMatch(/big\.log \(\d+ KB; not included/);
    expect(text).toContain("image.bin (binary; not included)");
    expect(text).toContain("Folder /workspace/payments-api/helm");
    expect(text).toContain('history_read {"conversation": "s1"}');
  });
});

describe("keeping an allowance an ask rule still overrides", () => {
  it("names the ask rule and how to narrow it without allowing more", () => {
    const perms = { default: "ask" as const, allow: ["git status *", "rm *"], ask: ["bash", "deploy"], deny: [] };
    const [s] = shadowedRules(perms, ["npm test *"]);
    expect(s).toEqual({ rule: "npm test *", ask: "bash", narrow: { removeAsk: "bash", moveToAsk: ["git status *", "rm *"], defaultMode: "ask" } });
    expect(shadowedRules({ ...perms, ask: ["deploy"] }, ["npm test *"])).toEqual([]);
  });

  it("offers no narrowing when anything not listed is allowed", () => {
    const [s] = shadowedRules({ default: "allow", allow: [], ask: ["bash(git *)"], deny: [] }, ["git push *"]);
    expect(s).toMatchObject({ ask: "bash(git *)", narrow: null });
  });
});
