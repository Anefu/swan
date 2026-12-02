import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CertAuthority } from "../proxy/ca.js";
import { paths, type Settings } from "../settings.js";
import { agentHome, defaultMount, skillPath, useWorkspaceLayout } from "./layout.js";
import { WorkspaceRuntime, passedEnv } from "./workspace.js";
import { groupMembers, runAndExit } from "./exit-test-helper.js";

const CA = "-----BEGIN CERTIFICATE-----\nU1dBTi1URVNU\n-----END CERTIFICATE-----";
let dir: string;

function runtime() {
  const settings = { proxyPort: 4999, runtime: { passEnv: ["MY_TOOL_HOME"] } } as unknown as Settings;
  return new WorkspaceRuntime(settings, { certPem: CA } as CertAuthority);
}

async function started(id = "s1", env: Record<string, string> = {}) {
  const rt = runtime();
  await rt.init();
  await rt.startSession({ sessionId: id, personaId: "p", folders: [{ hostPath: dir, mountPath: dir, mode: "rw" }], skills: [], env: { PERSONA_VAR: "x", ...env }, proxyUrl: rt.proxyUrl(id, "tok"), workdir: dir, cpus: 1, memory: "1g", pidsLimit: 100 });
  return rt;
}

beforeAll(async () => {
  useWorkspaceLayout(true);
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "swan-ws-")));
});
afterAll(async () => {
  useWorkspaceLayout(false);
  await fs.rm(dir, { recursive: true, force: true });
});

describe("the workspace layout", () => {
  afterEach(() => useWorkspaceLayout(true));
  it("puts folders and skills at their real paths and each conversation's home under PH_HOME", () => {
    expect(defaultMount("/work/repo")).toBe("/work/repo");
    expect(skillPath("tour", "/x/skills/tour")).toBe("/x/skills/tour");
    expect(agentHome("s9")).toBe(path.join(paths.home, "agents", "s9"));
    useWorkspaceLayout(false);
    expect(defaultMount("/Users/me/repo")).toBe("/workspace/repo");
    expect(skillPath("tour", "/x")).toBe("/skills/tour");
    expect(agentHome("s9")).toBe("/home/agent");
  });
});

describe("variables commands get from Swan's environment", () => {
  it("passes the basics and passEnv, never anything named like a secret", () => {
    const env = passedEnv(
      { PATH: "/bin", HOME: "/h", LC_ALL: "C", MY_TOOL_HOME: "/t", OTHER: "no", GITHUB_TOKEN: "s", CODER_AGENT_TOKEN: "s", MY_API_KEY: "s", ANTHROPIC_API_KEY: "s" },
      ["MY_TOOL_HOME", "GITHUB_TOKEN"],
    );
    expect(env).toEqual({ PATH: "/bin", HOME: "/h", LC_ALL: "C", MY_TOOL_HOME: "/t" });
  });
});

describe("commands in the workspace", () => {
  it("stream their output while they run, a character split across chunks kept whole", async () => {
    const rt = await started("s-live");
    const seen: { stream: string; text: string; at: number }[] = [];
    const t0 = Date.now();
    const r = await rt.execShell("s-live", "echo first; sleep 0.5; printf '\\xc3'; sleep 0.1; printf '\\xbc\\n'; echo oops >&2", { timeoutMs: 10_000, onOutput: (stream, text) => seen.push({ stream, text, at: Date.now() - t0 }) });
    expect(r).toMatchObject({ code: 0, stdout: "first\nü\n", stderr: "oops\n" });
    expect(seen[0]).toMatchObject({ stream: "stdout", text: "first\n" });
    expect(Date.now() - t0 - seen[0]!.at).toBeGreaterThan(400); // before the sleep ended, not with the result
    expect(seen.filter((s) => s.stream === "stdout").map((s) => s.text).join("")).toBe("first\nü\n");
    expect(seen.filter((s) => s.stream === "stderr").map((s) => s.text).join("")).toBe("oops\n");
    await rt.stopSession("s-live");
  });

  it("run in the folder, through Swan's proxy, trusting Swan's CA", async () => {
    const rt = await started();
    const r = await rt.execShell("s1", 'pwd; echo "$HTTPS_PROXY"; echo "$PERSONA_VAR"; echo "$SWAN_AGENT_HOME"; grep -c U1dBTi1URVNU "$SSL_CERT_FILE"', { timeoutMs: 10_000 });
    expect(r.code).toBe(0);
    expect(r.stdout.trim().split("\n")).toEqual([dir, "http://s1:tok@127.0.0.1:4999", "x", agentHome("s1"), "1"]);
    expect((await fs.stat(agentHome("s1"))).isDirectory()).toBe(true);
    await rt.stopSession("s1");
  });

  it("report a timeout as exit 124 and end what the command started", async () => {
    const rt = await started();
    const marker = path.join(dir, "late");
    await rt.execShell("s1", "true", { timeoutMs: 60_000 }); // reads the login environment once (seconds on a busy Mac), not part of what's timed
    const t0 = Date.now();
    const r = await rt.execShell("s1", `(sleep 2; touch ${marker}) & sleep 30`, { timeoutMs: 500 });
    expect(r.code).toBe(124);
    expect(Date.now() - t0).toBeLessThan(5_000);
    await new Promise((res) => setTimeout(res, 2_500));
    await expect(fs.stat(marker)).rejects.toThrow();
    await rt.stopSession("s1");
  });

  it("stop when the turn is interrupted", async () => {
    const rt = await started();
    const ac = new AbortController();
    const p = rt.execShell("s1", "sleep 30", { timeoutMs: 60_000, signal: ac.signal });
    setTimeout(() => ac.abort(), 200);
    expect((await p).code).not.toBe(0);
    await rt.stopSession("s1");
  });

  it("get the login shell's environment, read again only when a profile file changes", async () => {
    const home = path.join(dir, "home");
    await fs.mkdir(home, { recursive: true });
    const profile = path.join(home, ".bash_profile");
    const reads = path.join(home, "reads");
    await fs.writeFile(profile, `echo x >> "${reads}"\nexport FROM_PROFILE=one\nfn() { :; }\n`);
    const rt = await started("s1", { HOME: home });
    const run = async () => (await rt.execShell("s1", 'echo "$FROM_PROFILE $SWAN_CALL"; type fn >/dev/null 2>&1 && echo fn', { timeoutMs: 10_000, env: { SWAN_CALL: "c1" } })).stdout;
    expect(await run()).toBe("one c1\n"); // functions from the profile aren't there
    expect(await run()).toBe("one c1\n");
    expect((await fs.readFile(reads, "utf8")).length).toBe(2); // read once
    await fs.writeFile(profile, `echo x >> "${reads}"\nexport FROM_PROFILE=two\n`);
    await fs.utimes(profile, new Date(), new Date(Date.now() + 5_000));
    expect(await run()).toBe("two c1\n");
    expect((await fs.readFile(reads, "utf8")).length).toBe(4);
    await rt.stopSession("s1");
  });

  it("pass argv as is, with input, and refuse a conversation that isn't started", async () => {
    const rt = await started();
    const r = await rt.exec("s1", ["sh", "-c", 'cat; printf "%s" "$1"', "sh", "a b; rm -rf /"], { input: "in:" });
    expect(r.stdout).toBe("in:a b; rm -rf /");
    expect(() => rt.exec("nope", ["true"])).toThrow(/aren't running/);
    await rt.stopSession("s1");
    expect(() => rt.exec("s1", ["true"])).toThrow(/aren't running/);
  });

  it("refuse a folder that doesn't exist on this machine", async () => {
    const rt = runtime();
    await rt.init();
    await expect(
      rt.startSession({ sessionId: "s2", personaId: "p", folders: [{ hostPath: "/no/such/folder", mountPath: "/no/such/folder", mode: "rw" }], skills: [], env: {}, proxyUrl: "", workdir: "/", cpus: 1, memory: "1g", pidsLimit: 1 }),
    ).rejects.toThrow(/doesn't exist/);
  });
});

describe("Swan exiting while commands run in the workspace", () => {
  it("ends their process groups", async () => {
    const pgid = Number(
      await runAndExit(`
        import { WorkspaceRuntime } from "HERE/workspace.ts";
        import { useWorkspaceLayout } from "HERE/layout.ts";
        useWorkspaceLayout(true);
        const rt = new WorkspaceRuntime({ proxyPort: 1, runtime: { passEnv: [] } } as never, { certPem: "" } as never);
        (rt as unknown as { status: { available: boolean } }).status.available = true;
        await rt.startSession({ sessionId: "x", personaId: "p", folders: [], skills: [], env: {}, proxyUrl: "", workdir: process.cwd(), cpus: 1, memory: "1g", pidsLimit: 10 });
        void rt.exec("x", ["sh", "-c", "sleep 30 & echo $$; sleep 30"], { onStdout: (t) => { process.stdout.write(t); setTimeout(() => process.exit(0), 200); } });
      `),
    );
    expect(pgid).toBeGreaterThan(1);
    await vi.waitFor(() => expect(groupMembers(pgid)).toEqual([]), { timeout: 5000, interval: 100 });
  });
});
