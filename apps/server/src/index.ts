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
import { goalFollower, TrackerStore } from "./tracker.js";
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
  const triggers = new TriggerManager({
    personas,
    tracker,
    pollExec: (id, argv, ms) => sessions.pollExec(id, argv, ms),
  });
  triggers.on("changed", (personaId) => hub.broadcast({ type: "triggers.updated", personaId }));
  sessions.spendTurn = (id) => triggers.spendTurn(id);

  // Playbooks: each run's steps go through a hidden session of its persona (playbooks/host.ts).
  const playbooks = new PlaybookLibrary(personas);
  const runs = new RunManager(playbooks, new SessionRunHosts(sessions, (run, text, failed) => hub.broadcast({ type: "run.notified", runId: run.id, personaId: run.personaId, playbook: run.playbook, text, ...(run.goal ? { title: run.goal.title } : {}), ...(failed ? { failed } : {}) })));
  tellRuns = (approvals) => runs.approvalsChanged(approvals);
  playbooks.on("changed", (personaId) => hub.broadcast({ type: "playbooks.updated", personaId }));
  const followGoal = goalFollower(tracker);
  runs.on("updated", (run) => {
    hub.broadcast({ type: "run.updated", run });
    followGoal(run);
  });
  runs.on("step", (runId) => hub.broadcast({ type: "run.step", runId }));
  usage.on("recorded", (e) => runs.recordUsage(e.sessionId, e.costUsd, e.ts, e.credits));
  // Whatever starts by itself is a run: of a playbook, or of one step with the trigger's prompt.
  triggers.playbooks = {
    triggers: (personaId) => playbooks.approvedTriggers(personaId),
    start: async (personaId, playbook, inputs, origin) => void (await runs.start(personaId, playbook, inputs, origin)),
    startPrompt: async (personaId, prompt, origin) => void (await runs.startPrompt(personaId, origin.label, prompt, origin.kind)),
  };
  sessions.setPlaybooks({
    list: (personaId) => playbooks.list(personaId),
    start: (personaId, name, inputs, origin) => runs.start(personaId, name, inputs, origin),
    waitFor: (id, asResult) => runs.waitFor(id, asResult),
    unwait: (id) => runs.unwait(id),
  });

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

  // Runs resume once the sandbox runtime is up (an overdue one wakes once); only then does anything new start by itself.
  void runtime
    .init()
    .then(() => runtime.removeOrphans())
    .catch((e) => log.warn("main", `sandbox runtime: ${errMsg(e)}`))
    .finally(() => runs.load().catch((e) => log.error("playbooks", `could not resume runs: ${errMsg(e)}`)))
    .finally(() => triggers.start());
  void dropOldFiles(paths.audit, AUDIT_DAYS).catch((e) => log.warn("main", `could not tidy ${paths.audit}: ${errMsg(e)}`));

  let stopping = false;
  const shutdown = async (signal?: string) => {
    // A second Ctrl-C means now. A second TERM doesn't: a machine going down sends one to everybody, and so does swan-server.
    if (stopping && signal === "SIGTERM") return;
    if (stopping) process.exit(1);
    stopping = true;
    log.info("main", "shutting down: stopping session containers");
    runs.detachAll(); // first: a command killed below isn't one that failed, and its run resumes on the next start
    await sessions.shutdown().catch(() => {});
    await providers.shutdown().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", (s) => void shutdown(s));
  process.on("SIGTERM", (s) => void shutdown(s));
  // The launcher went away (quit or crashed): do not outlive it.
  process.on("disconnect", () => void shutdown("SIGTERM"));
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
