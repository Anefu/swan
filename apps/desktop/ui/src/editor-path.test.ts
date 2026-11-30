import { describe, expect, it } from "vitest";
import { hostCandidates } from "./editor-path";

const folders = [
  { hostPath: "/Users/me/code/api", mountPath: "/workspace/api", mode: "rw" as const },
  { hostPath: "/Users/me/docs/", mountPath: "/workspace/docs", mode: "ro" as const },
];

describe("a changed file on the Mac", () => {
  it("tries the folder the diff ran in, then each folder above it inside the persona folder", () => {
    expect(hostCandidates("src/pool.ts", "/workspace/api/services/worker", folders)).toEqual([
      "/Users/me/code/api/services/worker/src/pool.ts",
      "/Users/me/code/api/services/src/pool.ts",
      "/Users/me/code/api/src/pool.ts",
    ]);
  });

  it("maps absolute sandbox paths, and never leaves the persona's folders", () => {
    expect(hostCandidates("/workspace/docs/a.md", undefined, folders)).toEqual(["/Users/me/docs/a.md"]);
    expect(hostCandidates("/etc/passwd", "/workspace/api", folders)).toEqual([]);
    expect(hostCandidates("../../etc/passwd", "/workspace/api", folders)).toEqual([]);
    expect(hostCandidates("x.ts", "/tmp", folders)).toEqual([]);
  });

  it("tries each folder's root for a diff with no folder recorded", () => {
    expect(hostCandidates("README.md", undefined, folders)).toEqual(["/Users/me/code/api/README.md", "/Users/me/docs/README.md"]);
  });
});
