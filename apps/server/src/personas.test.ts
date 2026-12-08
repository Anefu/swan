import { promises as fs } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { ConnectionManager } from "./connections/manager.js";
import { PersonaStore } from "./personas.js";
import { SecretStore } from "./secrets.js";
import { paths, type Settings } from "./settings.js";
import { SkillRegistry } from "./skills.js";

const settings = { providers: {}, skillDirs: [], defaultModel: { provider: "none", id: "none" } } as unknown as Settings;
const store = new PersonaStore(settings, new ConnectionManager(new SecretStore(), settings), new SkillRegistry(settings));
const networkErrors = (yaml: string) => store.parse("p", yaml).errors.filter((e) => e.startsWith("network."));

describe("persona network settings", () => {
  beforeAll(() => fs.mkdir(paths.personas, { recursive: true }));

  it("accepts internal hosts in the same forms as allowed hosts", () => {
    expect(networkErrors(`name: P\nnetwork:\n  internal: [jira.corp.example.com, "*.corp.example.com", "build.corp.example.com:8443"]\n`)).toEqual([]);
    expect(networkErrors(`name: P\nnetwork:\n  internal: ["*", 10.0.0.0/8]\n`)).toEqual([
      'network.internal entry "*" must be a hostname, *.domain or host:port',
      'network.internal entry "10.0.0.0/8" must be a hostname, *.domain or host:port',
    ]);
  });

  it("checks otherCredentials like the other host lists", () => {
    expect(networkErrors(`name: P\nnetwork:\n  otherCredentials: [registry.corp.example.com]\n`)).toEqual([]);
    expect(networkErrors(`name: P\nnetwork:\n  otherCredentials: ["*"]\n`)).toEqual(['network.otherCredentials entry "*" must be a hostname, *.domain or host:port']);
  });

  it("saves internal hosts from Settings, and leaves the key out while there are none", async () => {
    await store.save("net-test", "name: Net test\nnetwork:\n  allow: [example.com]\n", { create: true });
    const view = store.configView("net-test");
    expect(view.networkInternal).toEqual([]);
    await store.saveConfig("net-test", view);
    expect(await fs.readFile(`${paths.personas}/net-test.yaml`, "utf8")).not.toContain("internal");

    const result = await store.saveConfig("net-test", { ...view, networkInternal: ["jira.corp.example.com"] });
    expect(result.appliedNow).toContain("network allowlist");
    expect(store.configView("net-test")).toMatchObject({ networkAllow: ["example.com"], networkInternal: ["jira.corp.example.com"] });
    expect(store.summary(store.get("net-test")!).networkInternal).toEqual(["jira.corp.example.com"]);
  });
});

describe("persona model", () => {
  it("changes from Settings, keeping maxTokens, and is left alone otherwise", async () => {
    await fs.mkdir(paths.personas, { recursive: true });
    const s = { ...settings, providers: { fake: { type: "openai" } } } as unknown as Settings;
    const st = new PersonaStore(s, new ConnectionManager(new SecretStore(), s), new SkillRegistry(s));
    const file = () => fs.readFile(`${paths.personas}/model-test.yaml`, "utf8");
    await st.save("model-test", "name: M\n", { create: true });
    const view = st.configView("model-test");
    expect(view.model).toEqual({ provider: "none", id: "none" });
    await st.saveConfig("model-test", { ...view, description: "d" });
    expect(await file()).not.toContain("model:");

    await st.save("model-test", "name: M\nmodel: { provider: fake, id: a, maxTokens: 9000 }\n");
    const r = await st.saveConfig("model-test", { ...st.configView("model-test"), model: { provider: "fake", id: "b", effort: "low" } });
    expect(r.appliedNow).toEqual(["model (new conversations and goals)"]);
    expect(st.get("model-test")!.config!.model).toEqual({ provider: "fake", id: "b", effort: "low", maxTokens: 9000 });
    const { model: _, ...older } = st.configView("model-test"); // an app from before this setting
    await st.saveConfig("model-test", older);
    expect(st.get("model-test")!.config!.model?.id).toBe("b");
    await expect(st.saveConfig("model-test", { ...older, model: { provider: "gone", id: "x" } })).rejects.toThrow('unknown provider "gone"');
  });
});

describe("persona permissions", () => {
  it("adds allow rules from an approval card once, keeping the others", async () => {
    await fs.mkdir(paths.personas, { recursive: true });
    await store.save("perm-test", "name: Perm test\npermissions:\n  allow: [read_file, \"cd *\"]\n  ask: [bash]\n", { create: true });
    await store.addAllowRules("perm-test", ["npm test *", "bash(npm test)", "cd *"]);
    await store.addAllowRules("perm-test", ["npm test *"]);
    expect(store.get("perm-test")!.config!.permissions).toMatchObject({ allow: ["read_file", "cd *", "npm test *", "bash(npm test)"], ask: ["bash"] });
    expect(store.parse("perm-test", await fs.readFile(`${paths.personas}/perm-test.yaml`, "utf8")).config!.permissions.allow).toContain("npm test *");
  });
});

describe("http MCP servers", () => {
  const urlErrors = (yaml: string) => store.parse("p", yaml).errors.filter((e) => e.includes(".url"));
  it("must use https when a header uses a credential", () => {
    const srv = (url: string, auth: string) => `name: P\nmcpServers:\n  gh:\n    url: ${url}\n    headers: { Authorization: "${auth}" }\n`;
    expect(urlErrors(srv("http://mcp.example.com/mcp", "Bearer {{credential:github/token}}"))).toEqual(["mcpServers.gh.url: a server whose headers use a credential must use https://"]);
    expect(urlErrors(srv("https://mcp.example.com/mcp", "Bearer {{credential:github/token}}"))).toEqual([]);
    expect(urlErrors(srv("http://localhost:3000/mcp", "Bearer static"))).toEqual([]);
  });
});

describe("persona files in workspace mode", () => {
  // Commands run as Swan's user there: a change to a persona's file that didn't come through Swan
  // (an agent widening its own rules) waits for the user.
  const ws = { ...settings, runtime: { type: "workspace" } } as unknown as Settings;
  const make = () => new PersonaStore(ws, new ConnectionManager(new SecretStore(), ws), new SkillRegistry(ws));
  const file = () => `${paths.personas}/guarded.yaml`;

  it("keep their approved settings when the file changes outside Swan, until you accept or discard", async () => {
    await fs.mkdir(paths.personas, { recursive: true });
    const a = make();
    await a.save("guarded", "name: Guarded\npermissions:\n  default: ask\n", { create: true });
    await fs.writeFile(file(), "name: Guarded\npermissions:\n  default: allow\n");
    await a.load();
    expect(a.get("guarded")!.config!.permissions.default).toBe("ask");
    expect(a.summary(a.get("guarded")!).changedOutside).toBe(true);
    const change = a.outsideChange("guarded")!;
    expect(change.changed).toContain("default: allow");
    await expect(a.save("guarded", "name: Guarded\n")).rejects.toThrow(/changed outside Swan/);
    // After a restart it still waits.
    const b = make();
    await b.load();
    expect(b.get("guarded")!.config!.permissions.default).toBe("ask");
    await expect(b.settleOutsideChange("guarded", "accept", "0".repeat(64))).rejects.toThrow(/changed again/);
    await b.settleOutsideChange("guarded", "accept", change.hash);
    expect(b.get("guarded")!.config!.permissions.default).toBe("allow");
    expect(b.summary(b.get("guarded")!).changedOutside).toBeUndefined();
    // Discard puts the approved text back.
    await fs.writeFile(file(), "name: Guarded\npermissions:\n  default: allow\n  allow: [bash]\n");
    await b.load();
    await b.settleOutsideChange("guarded", "discard");
    expect(await fs.readFile(file(), "utf8")).not.toContain("allow: [bash]");
    await b.remove("guarded");
  });

  it("with Podman, an edit on disk is the user's own and applies at once", async () => {
    await store.save("podman-edit", "name: P\npermissions:\n  default: ask\n", { create: true });
    await fs.writeFile(`${paths.personas}/podman-edit.yaml`, "name: P\npermissions:\n  default: deny\n");
    await store.load();
    expect(store.get("podman-edit")!.config!.permissions.default).toBe("deny");
    await store.remove("podman-edit");
  });
});
