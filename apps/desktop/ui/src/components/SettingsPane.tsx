import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { ShadowedRule, ConnectionStatus, CredentialRule, FolderMode, ModelOption, PermissionMode, PersonaConfigView, PersonaSummary, RuleApi, SubagentsConfig } from "@ph/shared";
import { api, personaExportUrl, serverMachine } from "../api";
import { conversationSession, NEW_PERSONA, useSelectedPersona, useStore, type SettingsDraft } from "../store";
import { allowanceRows, keepAllowances } from "../allowances";
import { CUSTOM_PRESET, fromRows, MODE_LABEL, MODES, presetOf, removeRule, setRuleMode, addRule, suggestRules, toRows, type RuleLists, type Suggestion } from "../rules";
import { CONNECTION_STATE, RULE_API_LABEL, RULE_APIS, RULE_PRESETS } from "../status";
import { clone, cls, errorMessage, isMissingEndpoint, sameJson } from "../util";
import { toYaml } from "../yaml";
import { focusPaneHead, PaneHead } from "./Cards";
import { IconChevronRight, IconMore, IconPlus, IconTrash, IconX } from "./icons";
import { TriggersEditor } from "./TriggersEditor";
import { OutsideChange, PlaybooksSection, usePlaybookSummary } from "./Playbooks";
import { Empty, Fold, Spinner } from "./ui";

/** Section titles, for the head of a section opened from the list. One noun per concept, as on the cards. */
const SECTION_TITLE: Record<string, string> = {
  name: "Name and instructions",
  folders: "Folders",
  hosts: "Network",
  connections: "Credentials",
  permissions: "Permissions",
  tools: "Skills and tools",
  subagents: "Sub-agents",
  triggers: "Schedules",
  away: "While you're away",
  playbooks: "Playbooks",
  memory: "Memory",
};

/** The parts of the persona each section edits, to mark the cards with unsaved edits. */
const SECTION_FIELDS: Record<string, Array<keyof PersonaConfigView>> = {
  name: ["name", "description", "instructions"],
  folders: ["folders"],
  hosts: ["networkAllow", "networkInternal", "networkOtherCredentials"],
  connections: ["connections"],
  permissions: ["permissions"],
  tools: ["skills", "mcpServers"],
  subagents: ["subagents"],
  triggers: ["schedules", "watchers"],
  away: ["unattended"],
  memory: ["memory"],
};

export function changedSections(base: PersonaConfigView, draft: PersonaConfigView): string[] {
  return Object.entries(SECTION_FIELDS)
    .filter(([, keys]) => keys.some((k) => !sameJson(base[k] ?? null, draft[k] ?? null)))
    .map(([id]) => id);
}

type PersonaAction = "export" | "delete" | null;

/**
 * Settings of the selected persona (or the new-persona draft), as groups of cards. A card opens its section on its own
 * screen with a way back; edits from every section collect in one draft and save together. Swan's own settings have their own pane.
 */
export function SettingsPane() {
  const { state, actions } = useStore();
  const persona = useSelectedPersona();
  const [action, setAction] = useState<PersonaAction>(null);
  const subject = state.settingsNew ? "New persona" : persona?.name;
  const opened = state.settingsSection && SECTION_TITLE[state.settingsSection] ? state.settingsSection : null;
  useEffect(() => setAction(null), [persona?.id, opened]);
  const back = () => {
    actions.setSettingsSection(null);
    window.setTimeout(() => document.getElementById(`set-${opened}`)?.focus(), 0);
  };
  return (
    <div className="pane">
      <PaneHead
        title={opened ? SECTION_TITLE[opened] : "Settings"}
        sub={subject}
        onBack={opened ? back : undefined}
        backLabel="Back to settings"
      >
        {!opened && !state.settingsNew && persona && <MoreMenu name={persona.name} onPick={setAction} />}
      </PaneHead>
      {state.settingsNew ? (
        <PersonaSettings key={NEW_PERSONA} draftKey={NEW_PERSONA} persona={null} action={null} onAction={setAction} />
      ) : persona ? (
        <PersonaSettings key={persona.id} draftKey={persona.id} persona={persona} action={action} onAction={setAction} />
      ) : (
        <div className="pane-body">
          <Empty
            title="No persona yet"
            action={
              <button type="button" className="btn primary" onClick={() => actions.openSettings({ isNew: true })}>
                Create a persona
              </button>
            }
          >
            A persona sets the folders, hosts, credentials and rules the agent works with.
          </Empty>
        </div>
      )}
    </div>
  );
}

/** "⋯" in the pane head: Export and Delete, which used to sit at the end of the list. */
function MoreMenu({ name, onPick }: { name: string; onPick: (a: PersonaAction) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    ref.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);
  const pick = (a: PersonaAction) => {
    setOpen(false);
    onPick(a);
  };
  return (
    <div className="more-menu">
      <button
        ref={btn}
        type="button"
        className="icon-btn"
        aria-label={`More for ${name}: export, delete`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <IconMore size={16} />
      </button>
      {open && (
        <div
          ref={ref}
          role="menu"
          aria-label={`More for ${name}`}
          className="popover more-menu-list"
          onKeyDown={(e) => {
            const items = [...(ref.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
            const i = items.indexOf(document.activeElement as HTMLElement);
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setOpen(false);
              btn.current?.focus();
            } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
            } else if (e.key === "Tab") setOpen(false);
          }}
        >
          <button type="button" role="menuitem" className="menu-item" onClick={() => pick("export")}>
            Export…
          </button>
          <div className="menu-sep" aria-hidden="true" />
          <button type="button" role="menuitem" className="menu-item danger" onClick={() => pick("delete")}>
            Delete persona…
          </button>
        </div>
      )}
    </div>
  );
}

// ---------- Persona settings ----------

function HostRows({
  list,
  errorKey,
  label,
  placeholder,
  hosts,
  errors,
  update,
}: {
  list: "networkAllow" | "networkInternal" | "networkOtherCredentials";
  errorKey: string;
  label: string;
  placeholder: string;
  hosts: string[];
  errors: Errors;
  update: (fn: (x: PersonaConfigView) => void) => void;
}) {
  return (
    <>
      {hosts.map((h, i) => (
        <div key={i}>
          <div className="row gap">
            <label className="grow">
              <span className="sr-only">
                {label} {i + 1}
              </span>
              <input
                className="input mono"
                value={h}
                placeholder={placeholder}
                aria-invalid={!!errors[`${errorKey}${i}`]}
                onChange={(e) => update((x) => void (x[list][i] = e.target.value))}
              />
            </label>
            <button type="button" className="icon-btn" aria-label={`Remove ${label.toLowerCase()} ${h || i + 1}`} onClick={() => update((x) => void x[list].splice(i, 1))}>
              <IconTrash />
            </button>
          </div>
          {errors[`${errorKey}${i}`] && <span className="field-error">{errors[`${errorKey}${i}`]}</span>}
        </div>
      ))}
      <button type="button" className="link-btn" onClick={() => update((x) => void x[list].push(""))}>
        <IconPlus /> Add {label.toLowerCase()}
      </button>
    </>
  );
}

function blankConfig(): PersonaConfigView {
  return {
    name: "",
    description: "",
    instructions: "",
    folders: [],
    networkAllow: [],
    networkInternal: [],
    networkOtherCredentials: [],
    connections: {},
    permissions: { default: "ask", allow: ["read_file", "list_dir", "glob", "grep", "load_skill"], ask: ["bash", "write_file", "edit_file"], deny: [] },
    skills: [],
    mcpServers: {},
    memory: { autoBrief: true, briefTokens: 2000, autoDream: true },
    subagents: subagentDefaults(),
    schedules: [],
    watchers: [],
    unattended: { allow: [], credentials: {}, maxTurnsPerDay: 30 },
  };
}

function subagentDefaults(): SubagentsConfig {
  return { agents: [], maxBackground: 4, maxTurns: 200 };
}

/** A server from before sub-agents sends no `subagents`; edit the defaults instead. */
function withDefaults(v: PersonaConfigView): PersonaConfigView {
  return { ...v, subagents: v.subagents ?? subagentDefaults(), networkInternal: v.networkInternal ?? [], networkOtherCredentials: v.networkOtherCredentials ?? [] };
}

const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HOST_RE = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/i;

type Errors = Record<string, string>;

function cleaned(v: PersonaConfigView): PersonaConfigView {
  const x = clone(v);
  x.name = x.name.trim();
  x.networkAllow = x.networkAllow.map((h) => h.trim()).filter(Boolean);
  x.networkInternal = x.networkInternal.map((h) => h.trim()).filter(Boolean);
  x.networkOtherCredentials = (x.networkOtherCredentials ?? []).map((h) => h.trim()).filter(Boolean);
  for (const k of ["allow", "ask", "deny"] as const) x.permissions[k] = x.permissions[k].map((r) => r.trim()).filter(Boolean);
  x.folders = x.folders.map((f) => ({ ...f, path: f.path.trim(), ...(f.mount ? { mount: f.mount.trim() } : {}) }));
  x.subagents.agents = x.subagents.agents.map((a) => ({ name: a.name.trim(), model: a.model.trim() }));
  if (x.unattended) x.unattended.allow = x.unattended.allow.map((r) => r.trim()).filter(Boolean);
  for (const t of [...(x.schedules ?? []), ...(x.watchers ?? [])]) t.name = t.name.trim();
  for (const pc of Object.values(x.connections))
    pc.rules = pc.rules.map((r) => ({
      ...r,
      credential: r.credential.trim(),
      allow: patterns(r.allow),
      ask: patterns(r.ask),
      deny: patterns(r.deny),
    }));
  return x;
}

function patterns(list: string[] | undefined): string[] {
  return (list ?? []).map((p) => p.trim()).filter(Boolean);
}

const RULE_CREDENTIAL_RE = /^[A-Za-z0-9_*?-]{1,64}$/;
const SUBAGENT_NAME_RE = /^[a-z0-9-]+$/;
const MODEL_REF_RE = /^[^/\s]+\/\S+$/;

function validate(d: PersonaConfigView, isNew: boolean, newId: string, taken: boolean, mcpError: string | null): Errors {
  const e: Errors = {};
  if (isNew) {
    if (!newId) e.id = "Choose a file name for the persona.";
    else if (!ID_RE.test(newId)) e.id = "Use lowercase letters, digits and single dashes.";
    else if (taken) e.id = "A persona with this file name already exists.";
  }
  if (!d.name.trim()) e.name = "Name is required.";
  d.folders.forEach((f, i) => {
    if (!f.path.trim()) e[`folder${i}`] = `Enter a folder path on ${serverMachine()}.`;
    else if (f.mount && !/^\/workspace\/[^/]+$/.test(f.mount)) e[`folder${i}`] = "Mount must look like /workspace/<name>.";
  });
  for (const [list, key] of [["networkAllow", "host"], ["networkInternal", "internal"], ["networkOtherCredentials", "other"]] as const)
    (d[list] ?? []).forEach((h, i) => {
      if (!h.trim()) e[`${key}${i}`] = "Enter a host or remove the row.";
      else if (!HOST_RE.test(h.trim())) e[`${key}${i}`] = "Use a hostname, *.domain or host:port.";
    });
  for (const [conn, pc] of Object.entries(d.connections))
    pc.rules.forEach((r, i) => {
      const c = r.credential.trim();
      if (!c) e[`rule-${conn}-${i}`] = "Choose a credential or enter a pattern.";
      else if (!RULE_CREDENTIAL_RE.test(c)) e[`rule-${conn}-${i}`] = "Use a credential name or a pattern with * and ?.";
    });
  const agentNames = new Set<string>();
  d.subagents.agents.forEach((a, i) => {
    const n = a.name.trim();
    const m = a.model.trim();
    if (!n) e[`sa-${i}`] = "Enter a name or remove the row.";
    else if (!SUBAGENT_NAME_RE.test(n) || n.length > 32) e[`sa-${i}`] = "Use lowercase letters, digits and dashes, at most 32.";
    else if (n.startsWith("-")) e[`sa-${i}`] = "Start the name with a letter or digit.";
    else if (n === "auto") e[`sa-${i}`] = "“auto” is reserved. Choose another name.";
    else if (agentNames.has(n)) e[`sa-${i}`] = "Another sub-agent has this name.";
    else if (m !== "auto" && !MODEL_REF_RE.test(m)) e[`sa-${i}`] = "Use provider/model, or auto.";
    agentNames.add(n);
  });
  const bg = d.subagents.maxBackground;
  if (!Number.isInteger(bg) || bg < 0 || bg > 32) e.maxBackground = "Use a whole number from 0 to 32.";
  const turns = d.subagents.maxTurns;
  if (!Number.isInteger(turns) || turns < 1 || turns > 1000) e.maxTurns = "Use a whole number from 1 to 1000.";
  if (!Number.isInteger(d.memory.briefTokens) || d.memory.briefTokens < 0) e.briefTokens = "Use a whole number of tokens.";
  if (mcpError) e.mcp = mcpError;
  return e;
}

/** A section's screen, shown when its card is opened. */
function Section({ id, children }: { id: string; children: ReactNode }) {
  const { state } = useStore();
  if (state.settingsSection !== id) return null;
  return <div className="set-body">{children}</div>;
}

/** Playbooks are files of their own, saved on their own: their card counts them, and what needs review. */
function PlaybooksCard({ personaId }: { personaId: string }) {
  return <SettingsCard id="playbooks" title="Playbooks" summary={usePlaybookSummary(personaId)} />;
}

/** One row of a settings group: opens its section, with a dot while it has unsaved edits. */
function SettingsCard({ id, title, summary, invalid, dirty }: { id: string; title: string; summary: string; invalid?: boolean; dirty?: boolean }) {
  const { actions } = useStore();
  return (
    <button
      id={`set-${id}`}
      type="button"
      className="set-row"
      onClick={() => {
        actions.setSettingsSection(id);
        focusPaneHead();
      }}
    >
      <span className="set-row-title">
        {title}
        {dirty && <span className="unsaved-dot" role="img" aria-label="Unsaved changes" />}
      </span>
      <span className={cls("set-row-sum", invalid && "tone-error")}>{invalid ? "Needs attention" : summary}</span>
      <IconChevronRight size={14} />
    </button>
  );
}

function SettingsGroup({ label, children }: { label?: string; children: ReactNode }) {
  const id = useId();
  return (
    <div className="set-group-wrap">
      {label && (
        <div className="set-group-label" id={id}>
          {label}
        </div>
      )}
      <section className="set-group" aria-labelledby={label ? id : undefined}>
        {children}
      </section>
    </div>
  );
}

function plural(n: number, w: string) {
  return `${n} ${w}${n === 1 ? "" : "s"}`;
}

/** A card summary naming up to two things, or counting them. */
function listSummary(names: string[], w: string) {
  return names.length <= 2 ? names.join(", ") : plural(names.length, w);
}

const PERMISSION_LABEL = MODE_LABEL;
const BUILTIN_TOOLS = ["bash", "read_file", "write_file", "edit_file", "list_dir", "glob", "grep", "load_skill"];

function foldersSummary(folders: PersonaConfigView["folders"]): string {
  if (!folders.length) return "None";
  const rw = folders.filter((f) => f.mode === "rw").length;
  const ro = folders.length - rw;
  return [rw && `${rw} can change`, ro && `${ro} can read`].filter(Boolean).join(", ");
}

function networkSummary(d: PersonaConfigView): string {
  const parts = [
    d.networkAllow.length && plural(d.networkAllow.length, "host"),
    d.networkInternal.length && `${d.networkInternal.length} company`,
    d.networkOtherCredentials?.length && `${d.networkOtherCredentials.length} other credentials`,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "None";
}

function credentialsSummary(d: PersonaConfigView, connections: ConnectionStatus[]): string {
  const names = Object.keys(d.connections);
  if (!names.length) return "None";
  const counts = new Map<string, number>();
  for (const n of names) {
    const c = connections.find((x) => x.name === n);
    const label = c ? CONNECTION_STATE[c.state].label.toLowerCase() : "not set up";
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts].map(([label, n]) => `${n} ${label}`).join(" · ");
}

function awaySummary(u: PersonaConfigView["unattended"]): string {
  const n = (u?.allow.length ?? 0) + Object.values(u?.credentials ?? {}).reduce((a, l) => a + l.length, 0);
  return n ? `${n} allowed` : "Nothing allowed";
}

function PersonaSettings({
  draftKey,
  persona,
  action,
  onAction,
}: {
  draftKey: string;
  persona: PersonaSummary | null;
  action: PersonaAction;
  onAction: (a: PersonaAction) => void;
}) {
  const { state, actions } = useStore();
  const isNew = draftKey === NEW_PERSONA;
  const entry: SettingsDraft | undefined = state.drafts[draftKey];
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [keeping, setKeeping] = useState<string | null>(null);
  // Kept rules an ask rule still overrides (ask beats allow), with how to narrow it.
  const [shadowed, setShadowed] = useState<ShadowedRule[]>([]);
  const [mcpText, setMcpText] = useState<string | null>(null);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [newModel, setNewModel] = useState<{ provider: string; id: string }>({ provider: "", id: "" });
  /** Bumped when the draft is replaced (discard, save), so open folder editors close. */
  const [foldersSeq, setFoldersSeq] = useState(0);

  const load = async () => {
    if (!persona) return;
    setLoading(true);
    setLoadError(null);
    try {
      const base = withDefaults(await api.config(persona.id));
      actions.setDraft(draftKey, { base, draft: clone(base) });
    } catch (e) {
      setLoadError(isMissingEndpoint(e) ? "This server does not offer persona settings yet." : errorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  // The persona file also changes outside this form: "Always allow" on a request adds a host, and an
  // editor or the Copilot model menu can change it. Follow it, and never let a stale form overwrite it.
  const entryRef = useRef(entry);
  entryRef.current = entry;
  const refresh = async () => {
    if (!persona || isNew) return;
    let fresh: PersonaConfigView;
    try {
      fresh = withDefaults(await api.config(persona.id));
    } catch {
      return;
    }
    const cur = entryRef.current;
    if (!cur || sameJson(cur.base, fresh)) return;
    if (sameJson(cur.base, cur.draft)) {
      actions.setDraft(draftKey, { base: fresh, draft: clone(fresh) });
      setFoldersSeq((n) => n + 1);
    } else actions.setDraft(draftKey, { ...cur, base: fresh, outdated: true });
  };

  useEffect(() => {
    if (entry) {
      void refresh(); // a form kept from earlier may be out of date
      return;
    }
    if (isNew) {
      const base = blankConfig();
      actions.setDraft(draftKey, { base, draft: clone(base), newId: "" });
    } else void load();
  }, [draftKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const summaryKey = persona ? JSON.stringify(persona) : "";
  useEffect(() => {
    if (entryRef.current) void refresh();
  }, [summaryKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // "Add rule…" from a blocked-request notice: add the rule to the draft once it is loaded, then show it.
  const [reveal, setReveal] = useState<{ id: string; n: number } | null>(null);
  const focus = state.settingsFocus;
  useEffect(() => {
    if (!entry || !persona || !focus || focus.personaId !== persona.id) return;
    actions.clearSettingsFocus();
    if (!focus.rule) {
      setReveal({ id: "", n: focus.seq });
      return;
    }
    const { connection, rule } = focus.rule;
    const rules = entry.draft.connections[connection]?.rules ?? [];
    const wanted = rule.allow ?? [];
    let idx = rules.findIndex((r) => r.credential === rule.credential && r.api === rule.api && wanted.every((p) => (r.allow ?? []).includes(p)));
    if (idx < 0) {
      idx = rules.length;
      const draft = clone(entry.draft);
      (draft.connections[connection] ??= { rules: [] }).rules.push(clone(rule));
      actions.setDraft(draftKey, { ...entry, draft, result: null, error: null });
    }
    setReveal({ id: `rule-${connection}-${idx}`, n: focus.seq });
  }, [entry, focus]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!reveal?.id) return;
    const t = window.setTimeout(() => {
      const el = document.getElementById(reveal.id);
      if (!el) return;
      el.scrollIntoView({ block: "center", behavior: "smooth" });
      el.querySelector<HTMLElement>("textarea, select, input")?.focus({ preventScroll: true });
      el.classList.add("flash");
      window.setTimeout(() => el.classList.remove("flash"), 1600);
    }, 60);
    return () => window.clearTimeout(t);
  }, [reveal]);

  const [tools, setTools] = useState<string[] | null>(null);
  useEffect(() => {
    if (state.settingsSection !== "permissions" || !persona || tools) return;
    api.personaTools(persona.id).then(
      (list) => setTools(list.map((t) => t.name)),
      () => setTools(BUILTIN_TOOLS),
    );
  }, [state.settingsSection, persona?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Default model for a new persona: the first model whose provider is ready.
  useEffect(() => {
    if (!isNew || newModel.id) return;
    const m = state.models?.find((x) => x.ready) ?? state.models?.[0];
    if (m) setNewModel({ provider: m.provider, id: m.id });
  }, [isNew, state.models, newModel.id]);

  if (!entry) {
    return (
      <div className="pane-body">
        {loading || !loadError ? (
          <div className="pane-state">
            <Spinner size={14} /> Loading settings…
          </div>
        ) : (
          <Empty
            title="Settings unavailable"
            action={
              <button type="button" className="btn" onClick={() => void load()}>
                Try again
              </button>
            }
          >
            {loadError}
          </Empty>
        )}
      </div>
    );
  }

  const d = entry.draft;
  const newId = entry.newId ?? "";
  const dirty = isNew || !sameJson(entry.base, entry.draft);
  const errors = validate(d, isNew, newId, state.personas.some((p) => p.id === newId), mcpError);
  const errorCount = Object.keys(errors).length;
  const session = persona ? conversationSession(state, persona.id) : null;
  const allowances = session?.allowances ?? [];
  const changed = isNew ? [] : changedSections(entry.base, entry.draft);

  /** Save a change to the persona now; unsaved edits stay a draft, with the same change made to them. */
  const saveNow = async (change: (v: PersonaConfigView) => PersonaConfigView) => {
    if (!persona) return;
    const nextBase = change(entry.base);
    let result = entry.result ?? null;
    let base = entry.base;
    if (!sameJson(nextBase, entry.base)) {
      result = await actions.saveConfig(persona.id, nextBase);
      base = nextBase;
      try {
        base = withDefaults(await api.config(persona.id));
      } catch {
        /* keep what we sent */
      }
    }
    actions.setDraft(draftKey, { ...entry, base, draft: change(entry.draft), result, error: null });
  };

  /**
   * Narrow an ask rule that overrides a kept allow rule: it leaves Ask, and the allow rules it also
   * overrode move to Ask, so nothing else is allowed that wasn't. Then the temporary rules go.
   */
  const narrow = async (sessionId: string, sh: ShadowedRule) => {
    if (!persona || !sh.narrow) return;
    const n = sh.narrow;
    setKeeping(sh.rule);
    try {
      await saveNow((v) => {
        const x = clone(v);
        x.permissions.ask = [...x.permissions.ask.filter((r) => r !== n.removeAsk), ...n.moveToAsk.filter((r) => !x.permissions.ask.includes(r))];
        x.permissions.allow = x.permissions.allow.filter((r) => !n.moveToAsk.includes(r));
        return x;
      });
      const left = shadowed.filter((x) => x.ask !== sh.ask);
      setShadowed(left);
      const freed = shadowed.filter((x) => x.ask === sh.ask).map((x) => x.rule);
      for (const r of allowances) if (freed.some((f) => r === f || r === `bash(${f.replace(/ \*$/, "")})`)) await actions.removeAllowance(sessionId, r);
    } catch (e) {
      actions.reportError(e, "Could not change the ask rule");
    } finally {
      setKeeping(null);
    }
  };

  /** Keep what was allowed for this conversation: save it to the persona now, then drop the temporary rules. */
  const keep = async (sessionId: string, rules: string[]) => {
    if (!persona) return;
    setKeeping(rules.join("\n"));
    try {
      const nextBase = keepAllowances(entry.base, rules);
      let result = entry.result ?? null;
      let base = entry.base;
      if (!sameJson(nextBase, entry.base)) {
        result = await actions.saveConfig(persona.id, nextBase);
        base = nextBase;
        try {
          base = withDefaults(await api.config(persona.id));
        } catch {
          /* keep what we sent */
        }
      }
      // Unsaved edits stay a draft; the kept rules join them.
      actions.setDraft(draftKey, { ...entry, base, draft: keepAllowances(entry.draft, rules), result, error: null });
      // An ask rule may still ask first. Then the temporary rule stays, so this conversation goes on as it was.
      const still = await api.shadowedRules(persona.id, rules).catch(() => [] as ShadowedRule[]);
      if (still.length) setShadowed([...shadowed.filter((x) => !rules.includes(x.rule)), ...still]);
      for (const r of rules) if (!still.some((x) => x.rule === r)) await actions.removeAllowance(sessionId, r);
    } catch (e) {
      actions.reportError(e, "Could not keep it in the persona");
    } finally {
      setKeeping(null);
    }
  };

  const update = (fn: (draft: PersonaConfigView) => void) => {
    const next = clone(d);
    fn(next);
    actions.setDraft(draftKey, { ...entry, draft: next, result: null, error: null });
  };

  const discard = () => {
    setMcpText(null);
    setMcpError(null);
    setFoldersSeq((n) => n + 1);
    if (isNew) {
      actions.setDraft(draftKey, null);
      actions.openSettings();
      return;
    }
    actions.setDraft(draftKey, { base: entry.base, draft: clone(entry.base) });
  };

  const save = async () => {
    if (errorCount > 0 || saving) return;
    setSaving(true);
    const d = cleaned(entry.draft);
    try {
      if (isNew) {
        if (!newModel.provider || !newModel.id) throw new Error("Choose a model for the persona.");
        const yaml = toYaml({
          name: d.name.trim(),
          description: d.description,
          model: { provider: newModel.provider, id: newModel.id },
          instructions: d.instructions,
          folders: d.folders.map((f) => ({ path: f.path.trim(), ...(f.mount ? { mount: f.mount } : {}), mode: f.mode })),
          skills: d.skills,
          mcpServers: d.mcpServers,
          connections: d.connections,
          network: { allow: d.networkAllow.map((h) => h.trim()), ...(d.networkInternal.length ? { internal: d.networkInternal.map((h) => h.trim()) } : {}), ...(d.networkOtherCredentials?.length ? { otherCredentials: d.networkOtherCredentials.map((h) => h.trim()) } : {}) },
          permissions: d.permissions,
        });
        const created = await actions.createPersona(newId, yaml);
        // Memory settings live outside the YAML template; apply them through the config view when available.
        try {
          await api.saveConfig(created.id, d);
        } catch {
          /* older server: defaults apply */
        }
        actions.setDraft(draftKey, null);
        actions.openSettings();
        actions.toast(
          created.errors.length ? "warn" : "success",
          created.errors.length ? `${created.name} was created but has problems: ${created.errors[0]}` : `${created.name} is ready.`,
          "Persona created",
        );
      } else if (persona) {
        const result = await actions.saveConfig(persona.id, d);
        let base = clone(d);
        try {
          base = withDefaults(await api.config(persona.id));
        } catch {
          /* keep what we sent */
        }
        setMcpText(null);
        setFoldersSeq((n) => n + 1);
        actions.setDraft(draftKey, { base, draft: clone(base), result, error: null });
      }
    } catch (e) {
      actions.setDraft(draftKey, { ...entry, error: errorMessage(e) });
    } finally {
      setSaving(false);
    }
  };

  const allSkills = Array.from(new Set([...state.skills.map((s) => s.name), ...d.skills])).sort();
  const toolNames = tools ?? BUILTIN_TOOLS;
  const recentCommands = Object.values(state.sessions)
    .filter((x) => persona && x.personaId === persona.id)
    .flatMap((x) => state.transcripts[x.id]?.items ?? [])
    .flatMap((it) => (it.kind === "tool_call" && it.name === "bash" && typeof (it.input as { command?: unknown })?.command === "string" ? [(it.input as { command: string }).command] : []))
    .slice(-200);
  const mcpValue = mcpText ?? JSON.stringify(d.mcpServers, null, 2);

  return (
    <>
      {/* Keyed by the open section, so each screen starts at the top. */}
      <div className={cls("pane-body", !state.settingsSection && "set-list")} key={state.settingsSection ?? "list"}>
        {!state.settingsSection && (
          <>
            {session && shadowed.length > 0 && (
              <ShadowedCard
                shadowed={shadowed}
                busy={!!keeping}
                onNarrow={(sh) => void narrow(session.id, sh)}
                onPermissions={() => actions.setSettingsSection("permissions")}
                onDismiss={() => setShadowed([])}
              />
            )}
            {session && allowances.length > 0 && (
              <AllowedCard
                allowances={allowances}
                keeping={keeping}
                onKeep={(rules) => void keep(session.id, rules)}
                onRemove={(rules) => void Promise.all(rules.map((r) => actions.removeAllowance(session.id, r)))}
                onReset={() => void actions.resetAllowances(session.id)}
              />
            )}
            {!isNew && persona && action === "export" && <ExportPersona persona={persona} onClose={() => onAction(null)} />}
            {!isNew && persona && action === "delete" && <DeletePersona persona={persona} onClose={() => onAction(null)} />}
            {!isNew && persona && <OutsideChange personaId={persona.id} />}
            <SettingsGroup>
              <SettingsCard
                id="name"
                title={isNew ? "Name and instructions" : "Instructions"}
                summary={isNew ? (d.name.trim() || "Not named yet") : d.description.trim() || (d.instructions.trim() ? plural(d.instructions.trim().split(/\s+/).length, "word") : "None")}
                invalid={!!(errors.name || errors.id)}
                dirty={changed.includes("name")}
              />
            </SettingsGroup>
            <SettingsGroup label="Access">
              <SettingsCard id="folders" title="Folders" summary={foldersSummary(d.folders)} invalid={d.folders.some((_, i) => errors[`folder${i}`])} dirty={changed.includes("folders")} />
              <SettingsCard
                id="hosts"
                title="Network"
                summary={networkSummary(d)}
                invalid={Object.keys(errors).some((k) => /^(host|internal|other)\d/.test(k))}
                dirty={changed.includes("hosts")}
              />
              <SettingsCard
                id="connections"
                title="Credentials"
                summary={credentialsSummary(d, state.connections)}
                invalid={Object.keys(errors).some((k) => k.startsWith("rule-"))}
                dirty={changed.includes("connections")}
              />
              <SettingsCard
                id="permissions"
                title="Permissions"
                summary={`${PERMISSION_LABEL[d.permissions.default]} by default · ${plural(d.permissions.allow.length + d.permissions.ask.length + d.permissions.deny.length, "rule")}`}
                dirty={changed.includes("permissions")}
              />
            </SettingsGroup>
            <SettingsGroup label="Abilities">
              <SettingsCard
                id="tools"
                title="Skills and tools"
                summary={[d.skills.length && plural(d.skills.length, "skill"), Object.keys(d.mcpServers).length && plural(Object.keys(d.mcpServers).length, "server")].filter(Boolean).join(" · ") || "None"}
                invalid={!!errors.mcp}
                dirty={changed.includes("tools")}
              />
              <SettingsCard
                id="subagents"
                title="Sub-agents"
                summary={d.subagents.agents.length ? `${d.subagents.agents.length} named` : "Auto only"}
                invalid={Object.keys(errors).some((k) => k.startsWith("sa-")) || !!errors.maxBackground || !!errors.maxTurns}
                dirty={changed.includes("subagents")}
              />
            </SettingsGroup>
            {d.schedules && (
              <SettingsGroup label="Automation">
                <SettingsCard
                  id="triggers"
                  title="Schedules"
                  summary={d.schedules.length + (d.watchers?.length ?? 0) ? [d.schedules.length && plural(d.schedules.length, "schedule"), d.watchers?.length && plural(d.watchers.length, "watcher")].filter(Boolean).join(" · ") : "None"}
                  dirty={changed.includes("triggers")}
                />
                {persona && <PlaybooksCard personaId={persona.id} />}
                <SettingsCard
                  id="away"
                  title="While you're away"
                  summary={awaySummary(d.unattended)}
                  dirty={changed.includes("away")}
                />
              </SettingsGroup>
            )}
            <SettingsGroup label="Memory">
              <SettingsCard
                id="memory"
                title="Memory"
                summary={[d.memory.autoBrief ? "Brief on" : "Brief off", d.memory.autoDream !== false ? "Auto-tidy" : ""].filter(Boolean).join(" · ")}
                invalid={!!errors.briefTokens}
                dirty={changed.includes("memory")}
              />
            </SettingsGroup>
          </>
        )}
        <Section id="name">
          {isNew && (
            <Field label="File name" error={errors.id} hint={`Saved as personas/${newId || "<name>"}.yaml`}>
              {(id) => (
                <input
                  id={id}
                  className="input mono"
                  value={newId}
                  placeholder="backend-dev"
                  spellCheck={false}
                  onChange={(e) =>
                    actions.setDraft(draftKey, { ...entry, newId: e.target.value.toLowerCase().replace(/[\s_]+/g, "-") })
                  }
                />
              )}
            </Field>
          )}
          <Field label="Name" error={errors.name}>
            {(id) => <input id={id} className="input" value={d.name} onChange={(e) => update((x) => void (x.name = e.target.value))} />}
          </Field>
          <Field label="Description">
            {(id) => (
              <input id={id} className="input" value={d.description} onChange={(e) => update((x) => void (x.description = e.target.value))} />
            )}
          </Field>
          <Field label="Instructions">
            {(id) => (
              <textarea
                id={id}
                className="input"
                rows={6}
                value={d.instructions}
                onChange={(e) => update((x) => void (x.instructions = e.target.value))}
              />
            )}
          </Field>
          {isNew && (
            <Field label="Model" hint="Change it later under the composer.">
              {(id) =>
                state.models && state.models.length > 0 ? (
                  <select
                    id={id}
                    className="input"
                    value={`${newModel.provider}\u0001${newModel.id}`}
                    onChange={(e) => {
                      const [provider, mid] = e.target.value.split("\u0001");
                      setNewModel({ provider, id: mid });
                    }}
                  >
                    {state.models.map((m) => (
                      <option key={`${m.provider}/${m.id}`} value={`${m.provider}\u0001${m.id}`}>
                        {m.label} · {m.provider}
                        {m.ready ? "" : " · needs key"}
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="row gap">
                    <input
                      id={id}
                      className="input"
                      placeholder="provider"
                      aria-label="Provider"
                      value={newModel.provider}
                      onChange={(e) => setNewModel({ ...newModel, provider: e.target.value })}
                    />
                    <input
                      className="input mono"
                      placeholder="model id"
                      aria-label="Model id"
                      value={newModel.id}
                      onChange={(e) => setNewModel({ ...newModel, id: e.target.value })}
                    />
                  </div>
                )
              }
            </Field>
          )}
        </Section>

        <Section id="folders">
          <Folders key={foldersSeq} folders={d.folders} errors={errors} update={update} />
        </Section>

        <Section id="hosts">
          <p className="hint">
            Hostnames or <span className="mono">*.domain</span>. <span className="mono">host:port</span> is always tunnelled and never
            gets credentials. Applies to the next request.
          </p>
          <Fold summary={`Public hosts · ${d.networkAllow.length}`} defaultOpen={d.networkAllow.some((_, i) => !!errors[`host${i}`])}>
          <HostRows list="networkAllow" errorKey="host" label="Host" placeholder="api.github.com" hosts={d.networkAllow} errors={errors} update={update} />
          </Fold>
          <div className="approved-hosts">
            <Fold summary={`On your company network · ${d.networkInternal.length}`} defaultOpen={d.networkInternal.some((_, i) => !!errors[`internal${i}`])}>
            <p className="hint">
              Hosts that resolve to private addresses (<span className="mono">10.x</span>, <span className="mono">172.16–31.x</span>,{" "}
              <span className="mono">192.168.x</span>), such as an internal Jira. They are allowed too. This Mac, link-local and{" "}
              <span className="mono">100.64.x</span> addresses stay unreachable.
            </p>
            <HostRows
              list="networkInternal"
              errorKey="internal"
              label="Internal host"
              placeholder="jira.corp.example.com"
              hosts={d.networkInternal}
              errors={errors}
              update={update}
            />
            </Fold>
          </div>
          <div className="approved-hosts">
            <Fold summary={`Other credentials allowed · ${(d.networkOtherCredentials ?? []).length}`} defaultOpen={(d.networkOtherCredentials ?? []).some((_, i) => !!errors[`other${i}`])}>
            <p className="hint">
              On hosts that get this persona's credentials, Swan refuses requests carrying any other credential, such as a token
              the agent found or was given. List a host here only if it needs one, like a registry token kept in a repository.
            </p>
            <HostRows
              list="networkOtherCredentials"
              errorKey="other"
              label="Host"
              placeholder="registry.corp.example.com"
              hosts={d.networkOtherCredentials ?? []}
              errors={errors}
              update={update}
            />
            </Fold>
          </div>
        </Section>

        <Section id="connections">
          <p className="hint">
            Rules say what each credential may be used for. Deny wins, then Ask, then Allow; a request nothing allows goes out
            without the credential. Values are managed in{" "}
            <button type="button" className="link-btn inline" onClick={actions.openSwanSettings}>
              Swan settings
            </button>
            .
          </p>
          {Object.entries(d.connections).map(([conn, pc]) => (
            <ConnectionRules
              key={conn}
              name={conn}
              rules={pc.rules}
              status={state.connections.find((c) => c.name === conn)}
              errors={errors}
              onChange={(fn) => update((x) => fn(x.connections[conn].rules))}
              onRemove={() => update((x) => void delete x.connections[conn])}
            />
          ))}
          <AddConnection
            used={Object.keys(d.connections)}
            onAdd={(c) => update((x) => void (x.connections[c.name] = { rules: [newRule(c)] }))}
          />
        </Section>

        <Section id="permissions">
          <div className="rule-default">
            <span className="grow">Anything not listed</span>
            <ModeSwitch
              label="Anything not listed"
              value={d.permissions.default}
              onChange={(m) => update((x) => void (x.permissions.default = m))}
            />
          </div>
          <p className="hint">Deny wins, then Ask, then Allow. Applies to the next call.</p>
          <RuleRows
            label="Permission rules"
            lists={d.permissions}
            onChange={(lists) => update((x) => void Object.assign(x.permissions, fromRows(toRows(lists))))}
            suggest={(typed, existing) =>
              suggestRules(typed, { tools: toolNames, mcpServers: Object.keys(d.mcpServers), recent: recentCommands, existing })
            }
            placeholder="Add a rule"
          />
          <p className="hint">
            A command that joins several, like <span className="mono">cd app &amp;&amp; npm test</span>, is allowed when every part is. A deny rule
            also catches the command inside <span className="mono">bash -c</span>, <span className="mono">sudo</span>,{" "}
            <span className="mono">env</span> and scripts on several lines.
          </p>
        </Section>

        <Section id="subagents">
          <div className="field">
            <span className="field-label">Sub-agents</span>
            {d.subagents.agents.map((a, i) => (
              <SubagentRow
                key={i}
                index={i}
                name={a.name}
                model={a.model}
                models={state.models}
                error={errors[`sa-${i}`]}
                onName={(v) => update((x) => void (x.subagents.agents[i].name = v))}
                onModel={(v) => update((x) => void (x.subagents.agents[i].model = v))}
                onRemove={() => update((x) => void x.subagents.agents.splice(i, 1))}
              />
            ))}
            <button type="button" className="link-btn" onClick={() => update((x) => void x.subagents.agents.push({ name: "", model: "auto" }))}>
              <IconPlus /> Add sub-agent
            </button>
            <p className="hint">Auto lets the agent choose the model and effort for each task.</p>
          </div>
          <Field label="Background agents at once" error={errors.maxBackground}>
            {(id) => (
              <input
                id={id}
                className="input short"
                type="number"
                min={0}
                max={32}
                value={Number.isFinite(d.subagents.maxBackground) ? d.subagents.maxBackground : ""}
                aria-invalid={!!errors.maxBackground}
                onChange={(e) => update((x) => void (x.subagents.maxBackground = e.target.value === "" ? Number.NaN : Number(e.target.value)))}
              />
            )}
          </Field>
          <Field label="Most turns per agent" error={errors.maxTurns}>
            {(id) => (
              <input
                id={id}
                className="input short"
                type="number"
                min={1}
                max={1000}
                value={Number.isFinite(d.subagents.maxTurns) ? d.subagents.maxTurns : ""}
                aria-invalid={!!errors.maxTurns}
                onChange={(e) => update((x) => void (x.subagents.maxTurns = e.target.value === "" ? Number.NaN : Number(e.target.value)))}
              />
            )}
          </Field>
          <p className="hint">
            The agent picks a sub-agent, its context and turns for each task, within these limits. Sub-agents can't start sub-agents.
          </p>
        </Section>

        <Section id="triggers">
          <TriggersEditor d={d} update={update} part="schedules" />
        </Section>
        <Section id="away">
          <TriggersEditor d={d} update={update} part="away" />
        </Section>
        {persona && !isNew && (
          <Section id="playbooks">
            <PlaybooksSection personaId={persona.id} />
          </Section>
        )}

        <Section id="tools">
          <h4>Skills</h4>
          {allSkills.length === 0 && <p className="muted small">No skills installed.</p>}
          {allSkills.length > 0 && (
          <Fold summary={`${d.skills.length} of ${allSkills.length} on`}>
          {allSkills.map((name) => {
            const s = state.skills.find((x) => x.name === name);
            return (
              <label key={name} className="check-row">
                <input
                  type="checkbox"
                  checked={d.skills.includes(name)}
                  onChange={(e) =>
                    update((x) => {
                      x.skills = e.target.checked ? [...x.skills, name] : x.skills.filter((n) => n !== name);
                    })
                  }
                />
                <span className="mono">{name}</span>
                <span className="muted small">· {s ? s.description : "not installed"}</span>
              </label>
            );
          })}
          </Fold>
          )}
          <Field
            label="MCP servers (JSON)"
            error={errors.mcp}
            hint="stdio servers run in the sandbox and see placeholders; http servers run on the host."
          >
            {(id) => (
              <textarea
                id={id}
                className="input mono"
                rows={Math.min(14, Math.max(3, mcpValue.split("\n").length))}
                value={mcpValue}
                spellCheck={false}
                onChange={(e) => {
                  setMcpText(e.target.value);
                  try {
                    const v = JSON.parse(e.target.value || "{}") as unknown;
                    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("Use an object keyed by server name.");
                    setMcpError(null);
                    update((x) => void (x.mcpServers = v as Record<string, unknown>));
                  } catch (err) {
                    setMcpError(err instanceof SyntaxError ? "Not valid JSON yet." : errorMessage(err));
                  }
                }}
              />
            )}
          </Field>
        </Section>

        <Section id="memory">
          <label className="check-row">
            <input type="checkbox" checked={d.memory.autoBrief} onChange={(e) => update((x) => void (x.memory.autoBrief = e.target.checked))} />
            <span>Load a memory brief at the start of each context</span>
          </label>
          <Field label="Brief size (tokens)" error={errors.briefTokens}>
            {(id) => (
              <input
                id={id}
                className="input"
                type="number"
                min={0}
                step={100}
                value={Number.isFinite(d.memory.briefTokens) ? d.memory.briefTokens : ""}
                onChange={(e) => update((x) => void (x.memory.briefTokens = e.target.value === "" ? Number.NaN : Number(e.target.value)))}
              />
            )}
          </Field>
          <label className="check-row">
            <input type="checkbox" checked={d.memory.autoDream !== false} onChange={(e) => update((x) => void (x.memory.autoDream = e.target.checked))} />
            <span>Tidy memory with /dream when a context fills up, and when a conversation you wrote in has been quiet for 10 minutes</span>
          </label>
          <p className="hint">Memory is private to this persona. Review what it holds in Memory, from the overview.</p>
        </Section>
      </div>

      {(dirty || entry.error || entry.result) && (
        <div className="pane-foot set-foot" aria-live="polite">
          {entry.error && (
            <p className="foot-error" role="alert">
              Not saved: {entry.error}
            </p>
          )}
          {!dirty && entry.result && <SaveSummary result={entry.result} />}
          {dirty && entry.outdated && (
            <p className="small tone-attention" role="status">
              Changed elsewhere since you opened it. Save replaces that; Discard shows it.
            </p>
          )}
          {dirty && (
            <div className="row gap">
              <span className={cls("grow", errorCount > 0 ? "tone-attention" : "muted")}>
                {errorCount > 0
                  ? `Fix ${plural(errorCount, "field")} to save`
                  : isNew
                    ? "New persona, not saved"
                    : plural(Math.max(1, changed.length), "unsaved change")}
              </span>
              <button type="button" className="btn ghost" onClick={discard} disabled={saving}>
                Discard
              </button>
              <button type="button" className="btn primary" onClick={() => void save()} disabled={saving || errorCount > 0}>
                {saving && <Spinner size={12} />}
                {isNew ? "Create persona" : "Save"}
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );
}

/** A file to share the persona: its settings, the connections it uses (never values) and, if chosen, its skills. */
function ExportPersona({ persona, onClose }: { persona: PersonaSummary; onClose: () => void }) {
  const [skills, setSkills] = useState<string[]>(persona.skills);
  const setOpen = (_: false) => onClose();
  return (
    <div className="inline-form" role="group" aria-label={`Export ${persona.name}`}>
      <p className="small">
        A file to share {persona.name}: its settings and the connections it uses, without any secret values. Check its instructions and
        environment variables before sharing.
      </p>
      {persona.hasSandboxTools && <p className="small">It includes the persona's sandbox tools and install script, so check those for internal addresses too.</p>}
      {persona.skills.length > 0 && (
        <div role="group" aria-label="Include skills">
          <p className="small muted">Include skills</p>
          {persona.skills.map((name) => (
            <label key={name} className="check-row">
              <input
                type="checkbox"
                checked={skills.includes(name)}
                onChange={(e) => setSkills((s) => (e.target.checked ? [...s, name] : s.filter((x) => x !== name)))}
              />
              <span className="mono">{name}</span>
            </label>
          ))}
        </div>
      )}
      <div className="row gap end">
        <a className="btn sm primary" href={personaExportUrl(persona.id, skills)} download={`${persona.id}.swan-persona.yaml`} onClick={() => setOpen(false)}>
          Download
        </a>
        <button type="button" className="btn sm" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** Removes the persona with its conversation, memory and attachments, after a confirmation. */
function DeletePersona({ persona, onClose }: { persona: PersonaSummary; onClose: () => void }) {
  const { actions } = useStore();
  const [busy, setBusy] = useState(false);
  const setConfirm = (_: false) => onClose();
  return (
    <div className="inline-form" role="group" aria-label={`Delete ${persona.name}`}>
      <p className="small">
        Delete {persona.name}? Its conversation, memory and attachments are deleted too. The folders it used are not touched.
      </p>
      <div className="row gap end">
        <button
          type="button"
          className="btn sm danger"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await actions.deletePersona(persona.id);
            } catch (e) {
              actions.reportError(e, "Could not delete the persona");
              setBusy(false);
            }
          }}
        >
          {busy && <Spinner size={10} />}
          Delete
        </button>
        <button type="button" className="btn sm" onClick={() => setConfirm(false)} disabled={busy}>
          Cancel
        </button>
      </div>
    </div>
  );
}

// ---------- Folders ----------

type FolderView = PersonaConfigView["folders"][number];

const FOLDER_GROUPS: Array<{ mode: FolderMode; label: string }> = [
  { mode: "rw", label: "Can change" },
  { mode: "ro", label: "Can read" },
];

function folderBase(path: string): string {
  return path.trim().replace(/\/+$/, "").split("/").pop() || "name";
}

/** Where the sandbox sees the folder: its mount, or /workspace/<folder name> as the server defaults it. */
function mountPathOf(f: FolderView): string {
  return f.mount?.trim() || `/workspace/${folderBase(f.path)}`;
}

/**
 * Folders grouped by access. Each row opens an inline editor; a folder with an error keeps its editor
 * open so the error stays next to its field. The edited folder stays in its group until the editor
 * closes, so changing its access does not move it (and focus) mid-edit.
 */
function Folders({
  folders,
  errors,
  update,
}: {
  folders: FolderView[];
  errors: Errors;
  update: (fn: (draft: PersonaConfigView) => void) => void;
}) {
  const [editing, setEditing] = useState<{ index: number; mode: FolderMode; isNew: boolean } | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const baseId = useId();
  const rowId = (i: number) => `${baseId}-row-${i}`;
  const fieldId = (i: number, field: "path" | "mount") => `${baseId}-${field}-${i}`;
  const addId = `${baseId}-add`;
  const ed = editing && editing.index < folders.length ? editing : null;
  const newIndex = ed?.isNew ? ed.index : -1;

  useEffect(() => {
    if (!focusId) return;
    document.getElementById(focusId)?.focus();
    setFocusId(null);
  }, [focusId]);

  const errorOf = (i: number) => errors[`folder${i}`];
  const isEmpty = (f: FolderView) => !f.path.trim() && !f.mount?.trim();

  const open = (i: number) => {
    setEditing({ index: i, mode: folders[i].mode, isNew: false });
    setFocusId(fieldId(i, "path"));
  };

  const remove = (i: number) => {
    update((x) => void x.folders.splice(i, 1));
    setEditing((e) => (!e || e.index === i ? null : e.index > i ? { ...e, index: e.index - 1 } : e));
    setFocusId(addId);
  };

  const close = (i: number) => {
    const f = folders[i];
    if (ed?.index === i && ed.isNew && isEmpty(f)) return remove(i);
    if (errorOf(i)) return setFocusId(fieldId(i, f.path.trim() ? "mount" : "path"));
    if (ed?.index === i) setEditing(null);
    setFocusId(rowId(i));
  };

  const add = () => {
    if (ed?.isNew && isEmpty(folders[ed.index])) return setFocusId(fieldId(ed.index, "path"));
    const index = folders.length;
    update((x) => void x.folders.push({ path: "", mode: "ro" }));
    setEditing({ index, mode: "ro", isNew: true });
    setFocusId(fieldId(index, "path"));
  };

  const editor = (f: FolderView, i: number) => (
    <FolderEditor
      folder={f}
      label={i === newIndex ? "New folder" : `Folder ${mountPathOf(f)}`}
      error={errorOf(i)}
      pathId={fieldId(i, "path")}
      mountId={fieldId(i, "mount")}
      onChange={(fn) => update((x) => fn(x.folders[i]))}
      onFocus={() => {
        if (ed?.index !== i) setEditing({ index: i, mode: f.mode, isNew: false });
      }}
      onDone={() => close(i)}
      onRemove={() => remove(i)}
    />
  );

  return (
    <>
      {folders.length === 0 && <p className="hint">The sandbox sees only the folders added here.</p>}
      {FOLDER_GROUPS.map((g) => {
        const rows = folders
          .map((f, i) => ({ f, i }))
          .filter(({ f, i }) => i !== newIndex && (ed?.index === i ? ed.mode : f.mode) === g.mode);
        if (rows.length === 0) return null;
        const labelId = `${baseId}-${g.mode}`;
        return (
          <div key={g.mode} className="folder-group">
            <span id={labelId} className="small muted">
              {g.label}
            </span>
            <ul className="folder-list" aria-labelledby={labelId}>
              {rows.map(({ f, i }) =>
                ed?.index === i || errorOf(i) ? (
                  <li key={i}>{editor(f, i)}</li>
                ) : (
                  <FolderRow key={i} id={rowId(i)} folder={f} onOpen={() => open(i)} onRemove={() => remove(i)} />
                ),
              )}
            </ul>
          </div>
        );
      })}
      {newIndex >= 0 && editor(folders[newIndex], newIndex)}
      <button id={addId} type="button" className="link-btn" onClick={add}>
        <IconPlus /> Add folder
      </button>
    </>
  );
}

function FolderRow({ id, folder, onOpen, onRemove }: { id: string; folder: FolderView; onOpen: () => void; onRemove: () => void }) {
  const mount = mountPathOf(folder);
  return (
    <li className="folder-item">
      <button
        id={id}
        type="button"
        className="folder-open"
        title={`${folder.path} → ${mount}`}
        aria-label={`Edit folder ${mount}, ${folder.path}`}
        onClick={onOpen}
      >
        <span className="folder-name mono">{mount.replace(/^\/workspace\//, "")}</span>
        <span className="folder-path small muted mono">{folder.path}</span>
      </button>
      <button type="button" className="icon-btn folder-remove" aria-label={`Remove folder ${mount}`} onClick={onRemove}>
        <IconTrash />
      </button>
    </li>
  );
}

function FolderEditor({
  folder,
  label,
  error,
  pathId,
  mountId,
  onChange,
  onFocus,
  onDone,
  onRemove,
}: {
  folder: FolderView;
  label: string;
  error?: string;
  pathId: string;
  mountId: string;
  onChange: (fn: (f: FolderView) => void) => void;
  onFocus: () => void;
  onDone: () => void;
  onRemove: () => void;
}) {
  // validate() reports one error per folder: the path when it is empty, otherwise the mount.
  const pathError = error && !folder.path.trim() ? error : undefined;
  const mountError = error && !pathError ? error : undefined;
  return (
    <div
      className="inline-form folder-edit"
      role="group"
      aria-label={label}
      onFocus={onFocus}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        onDone();
      }}
    >
      <Field label={`Path on ${serverMachine()}`} id={pathId} error={pathError}>
        {(id) => (
          <input
            id={id}
            className="input mono"
            value={folder.path}
            placeholder="~/code/project"
            spellCheck={false}
            aria-invalid={!!pathError}
            onChange={(e) => onChange((f) => void (f.path = e.target.value))}
          />
        )}
      </Field>
      <Field label="Mounted at" id={mountId} error={mountError}>
        {(id) => (
          <input
            id={id}
            className="input mono"
            value={folder.mount ?? ""}
            placeholder={`/workspace/${folderBase(folder.path)}`}
            spellCheck={false}
            aria-invalid={!!mountError}
            onChange={(e) => onChange((f) => void (f.mount = e.target.value || undefined))}
          />
        )}
      </Field>
      <Field label="Access">
        {(id) => (
          <select id={id} className="input" value={folder.mode} onChange={(e) => onChange((f) => void (f.mode = e.target.value as FolderMode))}>
            <option value="ro">Read-only</option>
            <option value="rw">Read-write</option>
          </select>
        )}
      </Field>
      <p className="hint">After saving, the sandbox restarts between turns to apply it.</p>
      <div className="row gap">
        <button type="button" className="btn sm" onClick={onDone}>
          Done
        </button>
        <span className="grow" />
        <button type="button" className="btn sm danger" onClick={onRemove}>
          Remove
        </button>
      </div>
    </div>
  );
}

// ---------- Sub-agents ----------

function SubagentRow({
  index,
  name,
  model,
  models,
  error,
  onName,
  onModel,
  onRemove,
}: {
  index: number;
  name: string;
  model: string;
  models: ModelOption[] | null;
  error?: string;
  onName: (v: string) => void;
  onModel: (v: string) => void;
  onRemove: () => void;
}) {
  const nameId = useId();
  const modelId = useId();
  const label = name.trim() || `sub-agent ${index + 1}`;
  const listed = models?.some((m) => `${m.provider}/${m.id}` === model) ?? false;
  return (
    <div className="folder-row">
      <div className="row gap even">
        <label htmlFor={nameId} className="sr-only">
          Name of sub-agent {index + 1}
        </label>
        <input
          id={nameId}
          className="input mono"
          value={name}
          placeholder="researcher"
          maxLength={32}
          spellCheck={false}
          aria-invalid={!!error}
          onChange={(e) => onName(e.target.value.toLowerCase().replace(/[\s_]+/g, "-"))}
        />
        <label htmlFor={modelId} className="sr-only">
          Model for {label}
        </label>
        {models && models.length > 0 ? (
          <select id={modelId} className="input" value={model} onChange={(e) => onModel(e.target.value)}>
            <option value="auto">Auto</option>
            {!listed && model !== "auto" && <option value={model}>{model}</option>}
            {models.map((m) => (
              <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
                {m.label} · {m.provider}
                {m.ready ? "" : " · needs key"}
              </option>
            ))}
          </select>
        ) : (
          <input
            id={modelId}
            className="input mono"
            value={model}
            placeholder="provider/model or auto"
            spellCheck={false}
            onChange={(e) => onModel(e.target.value)}
          />
        )}
        <button type="button" className="icon-btn" aria-label={`Remove sub-agent ${name.trim() || index + 1}`} onClick={onRemove}>
          <IconTrash />
        </button>
      </div>
      {error && <span className="field-error">{error}</span>}
    </div>
  );
}

// ---------- Connections ----------

const CUSTOM = "\u0001custom";

const PATTERN_HINT: Record<RuleApi, string> = {
  kubernetes: "verb resource[/sub] [in namespace], e.g. get pods in payments",
  aws: "service:Action, e.g. s3:GetObject or logs:Describe*",
  http: "METHOD /path, with * for one segment and ** for any, e.g. GET /repos/**",
};

function newRule(c: ConnectionStatus | undefined, credential?: string): CredentialRule {
  const name = credential ?? c?.credentials[0]?.name ?? "*";
  const kind = c?.credentials.find((x) => x.name === name)?.kind;
  return { credential: name, api: kind === "aws-sigv4" ? "aws" : "http", allow: [], ask: [], deny: [] };
}

function AddConnection({ used, onAdd }: { used: string[]; onAdd: (c: ConnectionStatus) => void }) {
  const { state, actions } = useStore();
  const free = state.connections.filter((c) => !used.includes(c.name));
  if (state.connections.length === 0)
    return (
      <p className="muted small">
        No connections yet. Add credentials in{" "}
        <button type="button" className="link-btn inline" onClick={actions.openSwanSettings}>
          Swan settings
        </button>
        .
      </p>
    );
  if (free.length === 0) return null;
  return (
    <label>
      <span className="sr-only">Add connection</span>
      <select
        className="input"
        value=""
        onChange={(e) => {
          const c = free.find((x) => x.name === e.target.value);
          if (c) onAdd(c);
        }}
      >
        <option value="">Add connection…</option>
        {free.map((c) => (
          <option key={c.name} value={c.name}>
            {c.name} · {c.type}
          </option>
        ))}
      </select>
    </label>
  );
}

function ConnectionRules({
  name,
  rules,
  status,
  errors,
  onChange,
  onRemove,
}: {
  name: string;
  rules: CredentialRule[];
  status: ConnectionStatus | undefined;
  errors: Errors;
  onChange: (fn: (rules: CredentialRule[]) => void) => void;
  onRemove: () => void;
}) {
  const st = status ? CONNECTION_STATE[status.state] : null;
  return (
    <div className="folder-row conn-card">
      <div className="row gap">
        <span className="grow">
          <span className="mono strong">{name}</span>
          {status && st && (
            <span className="muted small">
              {" "}
              · {status.type} · <span className={st.tone === "ok" ? undefined : `tone-${st.tone}`}>{st.label}</span>
            </span>
          )}
        </span>
        <button type="button" className="icon-btn" aria-label={`Remove connection ${name}`} onClick={onRemove}>
          <IconTrash />
        </button>
      </div>
      {!status && <span className="field-error">Not defined in config.yaml; these rules do nothing.</span>}
      {rules.length === 0 && <p className="muted small">No rules: requests go out without these credentials.</p>}
      <Fold summary={`${rules.length} ${rules.length === 1 ? "rule" : "rules"}`} defaultOpen={rules.length === 0 || !!Object.keys(errors).some((k) => k.startsWith(`rule-${name}-`))}>
      {rules.map((r, i) => (
        <RuleEditor
          key={i}
          id={`rule-${name}-${i}`}
          rule={r}
          status={status}
          error={errors[`rule-${name}-${i}`]}
          onChange={(fn) => onChange((rs) => fn(rs[i]))}
          onRemove={() => onChange((rs) => void rs.splice(i, 1))}
        />
      ))}
      <button
        type="button"
        className="link-btn"
        onClick={() => {
          const next = status?.credentials.find((c) => !rules.some((r) => r.credential === c.name))?.name ?? "*";
          onChange((rs) => void rs.push(newRule(status, next)));
        }}
      >
        <IconPlus /> Add rule
      </button>
      </Fold>
    </div>
  );
}

function RuleEditor({
  id,
  rule,
  status,
  error,
  onChange,
  onRemove,
}: {
  id: string;
  rule: CredentialRule;
  status: ConnectionStatus | undefined;
  error?: string;
  onChange: (fn: (r: CredentialRule) => void) => void;
  onRemove: () => void;
}) {
  const names = status?.credentials.map((c) => c.name) ?? [];
  const known = rule.credential === "*" || names.includes(rule.credential);
  const [custom, setCustom] = useState(!known);
  const showInput = custom || !known;
  const label = rule.credential || "new rule";
  const presets = RULE_PRESETS[rule.api];
  const inEffect = presetOf(rule);
  const [customOpen, setCustomOpen] = useState(false);
  const customPatterns = customOpen || inEffect === CUSTOM_PRESET;
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (custom && known) inputRef.current?.focus();
  }, [custom]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="rule-edit" id={id}>
      <div className="rule-head">
        <label className="mini-select">
          <span className="sr-only">Credential for rule {label}</span>
          <select
            value={showInput ? CUSTOM : rule.credential}
            onChange={(e) => {
              const v = e.target.value;
              if (v === CUSTOM) setCustom(true);
              else {
                setCustom(false);
                onChange((r) => void (r.credential = v));
              }
            }}
          >
            {names.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
            <option value="*">Every credential (*)</option>
            <option value={CUSTOM}>Name or pattern…</option>
          </select>
        </label>
        <label className="mini-select">
          <span className="sr-only">API for rule {label}</span>
          <select value={rule.api} onChange={(e) => onChange((r) => void (r.api = e.target.value as RuleApi))}>
            {RULE_APIS.map((a) => (
              <option key={a} value={a}>
                {RULE_API_LABEL[a]}
              </option>
            ))}
          </select>
        </label>
        <PresetSwitch
          label={`Preset for rule ${label}`}
          presets={[...Object.keys(presets), CUSTOM_PRESET]}
          value={customPatterns ? CUSTOM_PRESET : inEffect}
          onChange={(name) => {
            const p = presets[name];
            if (p) {
              setCustomOpen(false);
              onChange((r) => Object.assign(r, clone(p)));
            } else setCustomOpen(true);
          }}
        />
        <span className="grow" />
        <button type="button" className="icon-btn sm" aria-label={`Remove rule ${label}`} onClick={onRemove}>
          <IconX size={13} />
        </button>
      </div>
      {showInput && (
        <label>
          <span className="sr-only">Credential name or pattern for rule {label}</span>
          <input
            ref={inputRef}
            className="input mono sm"
            value={rule.credential}
            placeholder="name, or a pattern like prod-*"
            spellCheck={false}
            aria-invalid={!!error}
            onChange={(e) => onChange((r) => void (r.credential = e.target.value))}
          />
        </label>
      )}
      {error && <span className="field-error">{error}</span>}
      {customPatterns && (
        <RuleRows
          label={`Patterns for ${label}`}
          lists={rule}
          onChange={(lists) => onChange((r) => Object.assign(r, lists))}
          suggest={(typed, existing) => credentialSuggestions(rule.api, typed, existing)}
          placeholder={`Add a pattern, e.g. ${PATTERN_HINT[rule.api].split("e.g. ")[1] ?? ""}`}
        />
      )}
    </div>
  );
}

function SaveSummary({ result }: { result: NonNullable<SettingsDraft["result"]> }) {
  const { state } = useStore();
  // Use the live persona, so a problem fixed since the save is not shown.
  const live = state.personas.find((p) => p.id === result.persona.id) ?? result.persona;
  return (
    <div className="save-summary">
      <p>
        <strong>Saved.</strong>
        {result.appliedNow.length > 0 && ` Applied now: ${result.appliedNow.join(", ")}.`}
        {result.nextStart.length > 0 && ` Applied later: ${result.nextStart.join(", ")}.`}
      </p>
      {(result.notes ?? []).map((n, i) => (
        <p key={i} className="muted">
          {n}
        </p>
      ))}
      {live.errors.length > 0 && (
        <p className="tone-attention">
          Still to fix before {live.name} can start: {live.errors.join("; ")}
        </p>
      )}
    </div>
  );
}

function Field({
  label,
  hint,
  error,
  id: fixedId,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  /** For a field that is focused from elsewhere. */
  id?: string;
  children: (id: string) => ReactNode;
}) {
  const autoId = useId();
  const id = fixedId ?? autoId;
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      {children(id)}
      {hint && !error && <span className="hint">{hint}</span>}
      {error && <span className="field-error">{error}</span>}
    </div>
  );
}

// ---------- Allowed for this conversation ----------

/** What "Allow … for this conversation" allowed, hosts, commands and credential uses together; shown only while there is some. */
function AllowedCard({
  allowances,
  keeping,
  onKeep,
  onRemove,
  onReset,
}: {
  allowances: string[];
  keeping: string | null;
  onKeep: (rules: string[]) => void;
  onRemove: (rules: string[]) => void;
  onReset: () => void;
}) {
  const rows = allowanceRows(allowances);
  const id = useId();
  return (
    <section className="allowed-card" aria-labelledby={id}>
      <div className="row gap">
        <span id={id} className="strong grow">
          Allowed for this conversation <span className="muted">· {rows.length}</span>
        </span>
        <button type="button" className="link-btn small muted-link" onClick={onReset} disabled={!!keeping}>
          Reset all
        </button>
      </div>
      <ul className="allowed-list">
        {rows.map((r) => (
          <li key={r.key} className="allowed-row">
            <span className="allowed-kind small muted">{r.label}</span>
            <span className="mono grow allowed-text" title={r.text}>
              {r.text}
            </span>
            {keeping === r.rules.join("\n") && <Spinner size={10} />}
            <button type="button" className="icon-btn sm row-hover" aria-label={`Remove ${r.text}`} onClick={() => onRemove(r.rules)} disabled={!!keeping}>
              <IconX size={13} />
            </button>
            <button type="button" className="link-btn small" onClick={() => onKeep(r.rules)} disabled={!!keeping} aria-label={`Keep ${r.text} in the persona`}>
              Keep
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * A kept allow rule that an ask rule still overrides (ask beats allow): said plainly, with an offer to
 * narrow that ask rule when that allows nothing else. Never changed without the click.
 */
function ShadowedCard({ shadowed, busy, onNarrow, onPermissions, onDismiss }: { shadowed: ShadowedRule[]; busy: boolean; onNarrow: (s: ShadowedRule) => void; onPermissions: () => void; onDismiss: () => void }) {
  const byAsk = [...new Map(shadowed.map((s) => [s.ask, s])).values()];
  return (
    <section className="allowed-card shadowed-card" role="status">
      <div className="row gap">
        <span className="strong grow">Kept, but an Ask rule still asks first</span>
        <button type="button" className="icon-btn sm" aria-label="Dismiss" onClick={onDismiss}>
          <IconX size={13} />
        </button>
      </div>
      {byAsk.map((s) => {
        const kept = shadowed.filter((x) => x.ask === s.ask).map((x) => x.rule);
        return (
          <div key={s.ask} className="shadowed-row">
            <p className="small">
              <span className="mono">{kept.join(", ")}</span> is allowed now, but the Ask rule <span className="mono">{s.ask}</span> matches it too, and Ask beats Allow. It still
              works in this conversation.
            </p>
            {s.narrow ? (
              <>
                <p className="small muted">
                  Narrowing takes <span className="mono">{s.ask}</span> out of Ask: what it covered is asked about anyway, since anything not listed{" "}
                  {s.narrow.defaultMode === "deny" ? "is denied" : "asks"}
                  {s.narrow.moveToAsk.length > 0 && (
                    <>
                      , and <span className="mono">{s.narrow.moveToAsk.join(", ")}</span> {s.narrow.moveToAsk.length === 1 ? "moves" : "move"} from Allow to Ask, so {s.narrow.moveToAsk.length === 1 ? "it keeps" : "they keep"} asking
                    </>
                  )}
                  .
                </p>
                <div className="row gap">
                  <button type="button" className="btn sm" disabled={busy} onClick={() => onNarrow(s)}>
                    Narrow the Ask rule
                  </button>
                  <button type="button" className="link-btn small muted-link" onClick={onPermissions}>
                    Open Permissions
                  </button>
                </div>
              </>
            ) : (
              <p className="small muted">
                Anything not listed is allowed for this persona, so taking <span className="mono">{s.ask}</span> out of Ask would allow more than this.{" "}
                <button type="button" className="link-btn small" onClick={onPermissions}>
                  Change it in Permissions
                </button>
              </p>
            )}
          </div>
        );
      })}
    </section>
  );
}

// ---------- Rule rows ----------

/** Allow | Ask | Deny as a small radio group. */
function ModeSwitch({ label, value, onChange, small }: { label: string; value: PermissionMode; onChange: (m: PermissionMode) => void; small?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={ref}
      role="radiogroup"
      aria-label={label}
      className={cls("mode-switch", small && "sm")}
      onKeyDown={(e) => {
        if (!["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"].includes(e.key)) return;
        e.preventDefault();
        const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : -1;
        const next = MODES[(MODES.indexOf(value) + step + MODES.length) % MODES.length]!;
        onChange(next);
        window.setTimeout(() => ref.current?.querySelector<HTMLElement>("[aria-checked=true]")?.focus(), 0);
      }}
    >
      {MODES.map((m) => (
        <button
          key={m}
          type="button"
          role="radio"
          aria-checked={m === value}
          tabIndex={m === value ? 0 : -1}
          className={cls("mode-btn", m === value && "is-on")}
          onClick={() => onChange(m)}
        >
          {MODE_LABEL[m]}
        </button>
      ))}
    </div>
  );
}

/**
 * Rules as rows: an "Add a rule" field with suggestions, then one row per rule with its outcome. The
 * Allow/Ask/Deny control and remove show on hover or focus. Used for tool permissions and for the
 * patterns of a custom credential rule; the lists stay as the persona file keeps them.
 */
function RuleRows({
  label,
  lists,
  onChange,
  suggest,
  placeholder,
  addMode = "allow",
}: {
  label: string;
  lists: RuleLists;
  onChange: (lists: Required<RuleLists>) => void;
  suggest: (typed: string, existing: string[]) => Suggestion[];
  placeholder: string;
  addMode?: PermissionMode;
}) {
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const listId = useId();
  const baseId = useId();
  const rows = toRows(lists);
  const all = fromRows(rows);
  const existing = rows.map((r) => r.pattern);
  const options = open ? suggest(text, existing) : [];
  const rowKey = (mode: PermissionMode, pattern: string) => `${baseId}-${mode}-${pattern}`;

  useEffect(() => {
    if (!focusKey) return;
    document.getElementById(focusKey)?.querySelector<HTMLElement>("[aria-checked=true]")?.focus();
    setFocusKey(null);
  }, [focusKey]);

  const add = (pattern: string) => {
    const p = pattern.trim();
    if (!p) return;
    onChange(addRule(all, p, addMode));
    setText("");
    setOpen(false);
    setActive(0);
  };

  return (
    <div className="rule-rows">
      <div className="rule-add">
        <label className="rule-add-field">
          <IconPlus size={15} />
          <span className="sr-only">Add a rule</span>
          <input
            className="mono"
            value={text}
            placeholder={placeholder}
            spellCheck={false}
            autoComplete="off"
            role="combobox"
            aria-expanded={options.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={options.length ? `${listId}-${active}` : undefined}
            onChange={(e) => {
              setText(e.target.value);
              setOpen(true);
              setActive(0);
            }}
            onFocus={() => setOpen(true)}
            onBlur={() => window.setTimeout(() => setOpen(false), 120)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" && options.length) {
                e.preventDefault();
                setActive((active + 1) % options.length);
              } else if (e.key === "ArrowUp" && options.length) {
                e.preventDefault();
                setActive((active - 1 + options.length) % options.length);
              } else if (e.key === "Enter") {
                e.preventDefault();
                add(options[active]?.pattern ?? text);
              } else if (e.key === "Escape" && open) {
                e.preventDefault();
                e.stopPropagation();
                setOpen(false);
              }
            }}
          />
        </label>
        {options.length > 0 && (
          <div role="listbox" id={listId} aria-label="Suggestions" className="popover rule-suggest">
            {options.map((o, i) => (
              <div
                key={o.pattern}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={cls("rule-option", i === active && "is-active")}
                onMouseDown={(e) => {
                  e.preventDefault();
                  add(o.pattern);
                }}
                onMouseEnter={() => setActive(i)}
              >
                <span className="mono grow">{o.pattern}</span>
                <span className="small muted">{o.hint}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="muted small">No rules yet.</p>
      ) : (
        <ul className="rule-list" aria-label={label}>
          {rows.map((r) => (
            <li key={`${r.mode}-${r.pattern}`} id={rowKey(r.mode, r.pattern)} className="rule-row">
              <span className="mono grow rule-pattern" title={r.pattern}>
                {r.pattern}
              </span>
              <span className={cls("rule-mode small", `mode-${r.mode}`)} aria-hidden="true">
                {MODE_LABEL[r.mode]}
              </span>
              <span className="rule-controls">
                <ModeSwitch
                  small
                  label={r.pattern}
                  value={r.mode}
                  onChange={(m) => {
                    onChange(setRuleMode(all, r.pattern, r.mode, m));
                    setFocusKey(rowKey(m, r.pattern));
                  }}
                />
                <button type="button" className="icon-btn sm" aria-label={`Remove ${r.pattern}`} onClick={() => onChange(removeRule(all, r.pattern, r.mode))}>
                  <IconX size={13} />
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The preset a credential rule is on, as a choice; "Custom" shows its patterns. */
function PresetSwitch({ label, presets, value, onChange }: { label: string; presets: string[]; value: string; onChange: (name: string) => void }) {
  return (
    <label className="mini-select">
      <span className="sr-only">{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {presets.map((p) => (
          <option key={p} value={p}>
            {p}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Patterns from the presets for this API that match what was typed, then the typed text itself. */
function credentialSuggestions(api: RuleApi, typed: string, existing: string[]): Suggestion[] {
  const t = typed.trim().toLowerCase();
  const seen = new Set(existing);
  const out: Suggestion[] = [];
  for (const p of Object.values(RULE_PRESETS[api]))
    for (const x of [...p.allow, ...p.ask, ...p.deny])
      if (!seen.has(x) && (!t || x.toLowerCase().startsWith(t))) {
        seen.add(x);
        out.push({ pattern: x, hint: "from a preset" });
      }
  if (typed.trim() && !seen.has(typed.trim())) out.unshift({ pattern: typed.trim(), hint: "this pattern" });
  return out.slice(0, 6);
}
