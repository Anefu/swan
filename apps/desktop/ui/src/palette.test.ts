import { describe, expect, it } from "vitest";
import { remember, searchPalette, type PaletteItem } from "./palette";

const items: PaletteItem[] = [
  { id: "c:1", group: "Conversations", label: "Deploy 1.4.2-SNAPSHOT to cluster X", detail: "Deployer", icon: "chat", ts: "2026-11-28" },
  { id: "c:2", group: "Conversations", label: "Crash loop after deploy", detail: "Payments ops", icon: "chat", ts: "2026-11-21" },
  { id: "c:3", group: "Conversations", label: "Pool size alerts", detail: "Payments ops", icon: "chat", ts: "2026-11-29" },
  { id: "a:changes", group: "Actions", label: "Show changes", icon: "diff", hint: "⌘D" },
  { id: "a:rewind", group: "Actions", label: "Rewind…", icon: "rewind", hint: "Esc Esc" },
  { id: "a:new", group: "Actions", label: "New conversation", icon: "plus", hint: "⌘N" },
  { id: "p:deployer", group: "Personas", label: "Deployer", icon: "persona" },
  { id: "s:deployer:connections:KUBE_DEPLOY_TOKEN", group: "Settings", label: "Deployer › Credentials › KUBE_DEPLOY_TOKEN", icon: "settings" },
];

describe("the command palette's search", () => {
  it("finds conversations of every persona, actions, personas and settings", () => {
    const s = searchPalette("dep", items, []);
    const groups = Object.fromEntries(s.map((x) => [x.group, x.items.map((i) => i.id)]));
    expect(groups.Conversations).toEqual(["c:1", "c:2"]);
    expect(groups.Personas).toEqual(["p:deployer"]);
    expect(groups.Settings).toEqual(["s:deployer:connections:KUBE_DEPLOY_TOKEN"]);
    expect(groups.Actions).toBeUndefined();
  });

  it("puts the group with the best match first, so Enter takes it", () => {
    expect(searchPalette("show changes", items, [])[0]!.items[0]!.id).toBe("a:changes");
    expect(searchPalette("rewind", items, [])[0]!.group).toBe("Actions");
  });

  it("shows recent picks first when nothing is typed, then actions, the newest conversations and personas", () => {
    const s = searchPalette("", items, ["c:2", "gone", "a:new"]);
    expect(s.map((x) => x.group)).toEqual(["Recent", "Actions", "Conversations", "Personas"]);
    expect(s[0]!.items.map((i) => i.id)).toEqual(["c:2", "a:new"]);
    expect(s[2]!.items.map((i) => i.id)).toEqual(["c:3", "c:1"]);
  });

  it("ranks a recent pick above an equal match, and remembers picks without repeats", () => {
    const two: PaletteItem[] = [
      { id: "c:a", group: "Conversations", label: "Notes one", icon: "chat" },
      { id: "c:b", group: "Conversations", label: "Notes two", icon: "chat" },
    ];
    expect(searchPalette("notes", two, ["c:b"])[0]!.items[0]!.id).toBe("c:b");
    expect(remember(["a", "b", "c"], "c")).toEqual(["c", "a", "b"]);
  });

  it("marks the matched characters of the label", () => {
    expect(searchPalette("pool", items, [])[0]!.items[0]!.at).toEqual([0, 1, 2, 3]);
  });

  it("finds a playbook to run by part of its name", () => {
    const list: PaletteItem[] = [...items, { id: "r:p:deploy-snapshot", group: "Playbooks", label: "Run deploy-snapshot…", icon: "play" }, { id: "c:d", group: "Conversations", label: "Deploy 1.4.2 to cluster X", icon: "chat" }];
    const s = searchPalette("dep", list, []);
    expect(s.map((x) => x.group)).toContain("Playbooks");
    expect(s.find((x) => x.group === "Playbooks")!.items[0]!.id).toBe("r:p:deploy-snapshot");
  });
});
