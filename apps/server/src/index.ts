import { promises as fs } from "node:fs";
import path from "node:path";
import type { LauncherMessage, PendingApproval } from "@ph/shared";
import { ProviderRegistry } from "./agent/providers.js";
import { SessionManager, type Presence } from "./agent/session.js";
import { Hub, startApi } from "./api.js";
import { AttachmentStore } from "./attachments.js";
import { ConnectionManager } from "./connections/manager.js";
import { HomeInUseError, HomeLock, choosePort, moveLegacyHome } from "./home.js";
import { applyNetwork, loadExtraCas } from "./network.js";
import { migrateConnections } from "./connections/migrate.js";
import { ModelCatalog } from "./catalog.js";
import { DiffStore } from "./diffs.js";
import { SnapshotStore } from "./snapshots.js";
import { MentionIndex } from "./mentions.js";
import { TrackerStore } from "./tracker.js";
import { TriggerManager } from "./triggers.js";
import { MemoryStore } from "./memory.js";
import { PersonaStore } from "./personas.js";
import { UsageLedger } from "./usage.js";
import { CertAuthority } from "./proxy/ca.js";
import { EgressProxy } from "./proxy/egress.js";
import { useWorkspaceLayout } from "./sandbox/layout.js";
import { PodmanRuntime } from "./sandbox/podman.js";
import type { SandboxRuntime } from "./sandbox/runtime.js";
import { WorkspaceRuntime } from "./sandbox/workspace.js";
import { SecretStore } from "./secrets.js";
import { HOME_FROM_ENV, LEGACY_HOME, ensureHome, loadSettings, paths } from "./settings.js";
import { SkillRegistry } from "./skills.js";
import { debounce, errMsg, exists, log, randomId, writeFileAtomic } from "./util.js";
import { PlaybookLibrary } from "./playbooks/library.js";
import { RunManager } from "./playbooks/manager.js";
import { SessionRunHosts } from "./playbooks/host.js";
import { SuggestionInbox } from "./playbooks/suggestions.js";

async function apiToken(): Promise<string> {
  if (await exists(paths.apiToken)) {
    const t = (await fs.readFile(paths.apiToken, "utf8")).trim();
    if (t.length >= 32) return t;
  }
  const t = randomId("", 24);
  await writeFileAtomic(paths.apiToken, t, 0o600);
  return t;
}

const AUDIT_DAYS = 90; // how long the log of requests through the proxy is kept

async function dropOldFiles(dir: string, days: number) {
  for (const f of await fs.readdir(dir)) {
    const day = /(\d{4}-\d{2}-\d{2})/.exec(f)?.[1];
    if (day && Date.now() - Date.parse(day) > days * 86_400_000) await fs.rm(path.join(dir, f));
  }
}

const VERSION = process.env.SWAN_VERSION ?? "dev";

// Only when a launcher started the server with a channel: the desktop app (an Electron utility
// process, with parentPort) or a Node parent (an IPC channel, in tests and development).
const parentPort = (process as { parentPort?: { postMessage(m: unknown): void } }).parentPort;
const tellLauncher = (msg: LauncherMessage) =>
  new Promise<void>((resolve) => {
    if (parentPort) return resolve(parentPort.postMessage(msg));
    if (!process.send || !process.connected) return resolve();
    process.send(msg, undefined, {}, () => resolve());
  });

async function main() {
  if (!HOME_FROM_ENV) await moveLegacyHome(LEGACY_HOME, paths.home);
  await ensureHome();
  const settings = await loadSettings();
  // Before personas load: where their folders appear depends on it.
  useWorkspaceLayout(settings.runtime.type === "workspace");
  const token = await apiToken();
  const lock = await HomeLock.claim({ home: paths.home, file: paths.serverLock, token, configPort: settings.port, version: VERSION });
  process.on("exit", () => lock.releaseSync());
  // The app asks for this: a taken port should not stop Swan from starting.
  const portFallback = process.env.PH_PORT_FALLBACK === "1";
  const extraCas = await loadExtraCas(settings.caFiles);
  await applyNetwork(settings, extraCas, paths.extraCa);

  // Model-provider keys stay host-side secrets; everything else becomes a connection once.
  const providerKeys = new Set(Object.values(settings.providers).flatMap((p) => (p.apiKeySecret ? [p.apiKeySecret] : p.type === "copilot" ? ["COPILOT_GITHUB_TOKEN"] : [])));
  await migrateConnections(providerKeys).catch((e) => log.error("connections", `could not convert credentials to connections: ${errMsg(e)}`));

  const secrets = new SecretStore();
  await secrets.tryLoad();
  secrets.watch();

  const connections = new ConnectionManager(secrets, settings);
  await connections.loadConfig();
  connections.watch();

  const skills = new SkillRegistry(settings);
  await skills.load();
  skills.watch();

  const personas = new PersonaStore(settings, connections, skills);
  await personas.load();
  personas.watch();

  const ca = await CertAuthority.load();
  const proxy = new EgressProxy(connections, ca, {
    upstreamProxy: settings.proxy ? { url: settings.proxy.url, noProxy: settings.proxy.noProxy, remoteDns: settings.proxy.remoteDns } : undefined,
    ownSubnets: [settings.runtime.subnet],
  });
  settings.proxyPort = await proxy.listen(await choosePort(settings.proxyPort, portFallback));

  const runtime: SandboxRuntime = settings.runtime.type === "workspace" ? new WorkspaceRuntime(settings, ca, extraCas) : new PodmanRuntime(settings, ca, extraCas);
  const providers = new ProviderRegistry(settings, secrets);
  const hub = new Hub();
  const memory = new MemoryStore();
  const tracker = new TrackerStore();
  const diffs = new DiffStore();
  const snapshots = new SnapshotStore();
  const mentions = new MentionIndex();
  const usage = new UsageLedger();
  await usage.load();
  const catalog = new ModelCatalog(settings, secrets, providers);
  const attachments = new AttachmentStore();
  // eslint-disable-next-line prefer-const
  let sessions: SessionManager;
  const presence: Presence = { away: false };
  let tellRuns: (approvals: PendingApproval[]) => void = () => {}; // set once runs exist
  sessions = new SessionManager({
    settings, runtime, presence, proxy, connections, personas, skills, providers, memory, tracker, diffs, snapshots, usage, attachments, catalog,
    broadcast: hub.broadcast,
    onApprovalsChanged: () => {
      const approvals = sessions.pendingApprovals();
      hub.broadcast({ type: "approvals.updated", approvals });
      tellRuns(approvals);
    },
  });
  memory.on("changed", (personaId) => hub.broadcast({ type: "memory.updated", personaId }));
  await sessions.loadAll();
  tracker.on("changed", (personaId) => hub.broadcast({ type: "tracker.updated", personaId }));
  // A schedule's or watcher's turn is a run of its own, with a page and no conversation (set below, once runs exist).
  let startTurn: (personaId: string, label: string, prompt: string) => void = () => {};
  const triggers = new TriggerManager({
    personas,
    tracker,
    target: (id) => ({ trigger: (label, prompt) => startTurn(id, label, prompt), pollExec: (argv, ms) => sessions.triggerTarget(id).pollExec(argv, ms) }),
  });
  triggers.on("changed", (personaId) => hub.broadcast({ type: "triggers.updated", personaId }));
  sessions.spendTurn = (id) => triggers.spendTurn(id);

  // Playbooks: each run's steps go through a hidden session of its persona (playbooks/host.ts).
  const playbooks = new PlaybookLibrary(personas);
  const inbox = new SuggestionInbox();
  await inbox.load();
  const runs = new RunManager(playbooks, new SessionRunHosts(sessions, inbox, (run, text, failed) => hub.broadcast({ type: "run.notified", runId: run.id, personaId: run.personaId, playbook: run.playbook, text, ...(run.goal ? { title: run.goal.title } : {}), ...(failed ? { failed } : {}) })), inbox);
  tellRuns = (approvals) => runs.approvalsChanged(approvals);
  playbooks.on("changed", (personaId) => hub.broadcast({ type: "playbooks.updated", personaId }));
  runs.on("updated", (run) => hub.broadcast({ type: "run.updated", run }));
  runs.on("step", (runId) => hub.broadcast({ type: "run.step", runId }));
  inbox.on("changed", (open, added) => hub.broadcast({ type: "suggestions.updated", suggestions: open, ...(added.length ? { added } : {}) }));
  usage.on("recorded", (e) => runs.recordUsage(e.sessionId, e.costUsd, e.ts, e.credits));
  startTurn = (personaId, label, prompt) => void runs.startTurn(personaId, label, prompt, label.startsWith("watcher") ? "watcher" : "schedule").catch((e) => log.error("triggers", `${personaId}: ${errMsg(e)}`));
  triggers.playbooks = {
    triggers: (personaId) => playbooks.approvedTriggers(personaId),
    start: async (personaId, playbook, inputs, origin) => void (await runs.start(personaId, playbook, inputs, origin)),
  };
  sessions.setPlaybooks({
    list: (personaId) => playbooks.list(personaId),
    start: (personaId, name, inputs, origin) => runs.start(personaId, name, inputs, origin),
    waitFor: (id, asResult) => runs.waitFor(id, asResult),
    unwait: (id) => runs.unwait(id),
  }, (s) => runs.sessionStatus(s));

  const personaSummaries = () => personas.list().map((p) => personas.summary(p));
  secrets.on("status", (error) => hub.broadcast({ type: "secrets.status", error }));
  secrets.on("changed", () => {
    catalog.invalidate();
    hub.broadcast({ type: "providers.updated", providers: providers.status() });
  });
  const broadcastConnections = debounce(() => hub.broadcast({ type: "connections.updated", connections: connections.status(), changed: [] }), 50);
  connections.on("updated", broadcastConnections);
  connections.on("changed", (changed) => {
    log.info("connections", `changed: ${changed.join(", ")}`);
    hub.broadcast({ type: "connections.updated", connections: connections.status(), changed });
    hub.broadcast({ type: "personas.updated", personas: personaSummaries() });
  });
  connections.on("configLoaded", () => personas.revalidate());
  personas.on("changed", () => {
    hub.broadcast({ type: "personas.updated", personas: personaSummaries() });
    broadcastConnections();
    sessions.onPersonasChanged();
  });
  skills.on("changed", () => personas.revalidate());
  runtime.on("status", (s) => hub.broadcast({ type: "runtime.status", runtime: s }));
  // Away once no window has been connected for awayAfterSeconds (a tunnel's blip isn't leaving).
  let awayTimer: NodeJS.Timeout | undefined;
  const presenceChanged = (windows: number) => {
    clearTimeout(awayTimer);
    if (windows > 0) sessions.setAway(false);
    else if (settings.awayAfterSeconds > 0) awayTimer = setTimeout(() => sessions.setAway(true), settings.awayAfterSeconds * 1000);
  };
  hub.onPresence = presenceChanged;
  presenceChanged(0);
  proxy.on("event", (e) => hub.broadcast({ type: "egress", event: e }));

  settings.port = await choosePort(settings.port, portFallback);
  const { port } = await startApi({ version: VERSION, settings, token, secrets, connections, personas, skills, runtime, proxy, providers, sessions, memory, usage, catalog, attachments, tracker, triggers, diffs, snapshots, mentions, playbooks, runs }, hub);
  await lock.update({ port, proxyPort: settings.proxyPort });
  log.info("main", `harness home: ${paths.home}`);
  void tellLauncher({ type: "ready", url: `http://127.0.0.1:${port}/`, port, proxyPort: settings.proxyPort, home: paths.home, version: VERSION });

  // Runs resume once the sandbox runtime is up (an overdue one wakes once).
  void runtime
    .init()
    .then(() => runtime.removeOrphans())
    .catch((e) => log.warn("main", `sandbox runtime: ${errMsg(e)}`))
    .finally(() => runs.load().catch((e) => log.error("playbooks", `could not resume runs: ${errMsg(e)}`)));
  triggers.start();
  void dropOldFiles(paths.audit, AUDIT_DAYS).catch((e) => log.warn("main", `could not tidy ${paths.audit}: ${errMsg(e)}`));

  let stopping = false;
  const shutdown = async () => {
    if (stopping) process.exit(1);
    stopping = true;
    log.info("main", "shutting down: stopping session containers");
    runs.detachAll(); // first: a command killed below isn't one that failed, and its run resumes on the next start
    await sessions.shutdown().catch(() => {});
    await providers.shutdown().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // The launcher went away (quit or crashed): do not outlive it.
  process.on("disconnect", shutdown);
}

// `swan playbook test …` runs a playbook against fakes instead of starting the server.
if (process.argv[2] === "playbook") {
  const { cli } = await import("./cli.js");
  process.exit(await cli(process.argv.slice(3)));
}

main().catch(async (e) => {
  log.error("main", errMsg(e));
  if (e instanceof HomeInUseError) await tellLauncher({ type: "home-in-use", home: e.home, url: e.url, pid: e.pid });
  else await tellLauncher({ type: "fatal", message: errMsg(e) });
  process.exit(e instanceof HomeInUseError ? 3 : 1);
});
