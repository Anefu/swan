import { useEffect, useId, useState } from "react";
import type { PlaybookSource, PlaybookSummary } from "@ph/shared";
import { api } from "../api";
import { useStore } from "../store";
import { cls, errorMessage } from "../util";
import { DiffView } from "./Items";
import { useLoad } from "./MemoryUsagePane";
import { Empty, Spinner } from "./ui";

const TEMPLATE = (name: string) => `// A goal: what you type fills \`what\`, and it is listed on the Goals screen.
// Without \`goal\` in meta it is a plain run, with any inputs. The README's Goals section shows one from a ticket to an MR.
export const meta = {
  name: "${name}",
  description: "What it does, in one line.",
  inputs: { what: "string" },
  goal: { from: "what", stages: ["Plan", "..."], repo: "." }, // "...": the stages the agent sets. repo: each goal gets a checkout of its own
};

await stage("Plan");
const notes = [];
let plan, answer;
do {
  plan = await agent({ prompt: "Plan this and set the stages the work needs.", sees: { what: inputs.what, plan, notes }, output: { text: "string" } });
  answer = await ask("Approve the plan", { detail: plan.text, options: ["Approve plan", "Send back"] });
  if (answer.comment) notes.push(answer.comment);
} while (answer.option !== "Approve plan");

let s;
while ((s = await nextStage())) {
  await agent({
    prompt: \`Do this stage of the plan, and commit it: \${s}\`,
    sees: { what: inputs.what, plan, notes },
    output: { summary: "string" },
    check: { "Tests": () => run\`npm test\` }, // your own commands: the agent's work counts once they pass
  });
}
`;

const TRUST: Record<PlaybookSummary["trust"], string> = {
  approved: "",
  changed: "Changed outside Swan",
  new: "New version from the repo",
};

/** One playbook: its text, a diff of what would change, and Save, Approve or Run. */
function Editor({ personaId, name, isNew, onClose }: { personaId: string; name: string; isNew: boolean; onClose: () => void }) {
  const { actions } = useStore();
  const [src, setSrc] = useState<PlaybookSource | null>(null);
  const [text, setText] = useState(isNew ? TEMPLATE(name) : "");
  const [view, setView] = useState<"edit" | "diff">("edit");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  useEffect(() => {
    if (isNew) return;
    void api.playbook(personaId, name).then(
      (s) => {
        setSrc(s);
        setText(s.source);
        // A version waiting for approval opens on its diff.
        if (s.summary.trust !== "approved") setView("diff");
      },
      (e) => setError(errorMessage(e)),
    );
  }, [personaId, name, isNew]);
  const s = src?.summary;
  const repo = s?.source === "repo";
  // What the diff compares: the approved version, against the file now (an outside change) or the draft.
  const before = src ? (src.approved ?? (s?.trust === "new" ? "" : src.source)) : "";
  const after = s && s.trust !== "approved" ? src!.source : text;
  const dirty = isNew || (src !== null && text !== src.source);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.savePlaybook(personaId, name, text);
      actions.toast("success", `Saved ${name}. Runs started from now on use this version; running ones pick it up at their next checkpoint.`, "Playbooks");
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const approve = async () => {
    if (!s) return;
    setBusy(true);
    setError(null);
    try {
      await api.approvePlaybook(personaId, name, s.hash);
      actions.toast("success", `Approved this version of ${name}.`, "Playbooks");
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="pb-editor">
      <div className="row gap">
        <h4 className="grow">
          {name}
          {s && s.trust !== "approved" && <span className="tone-attention small"> · {TRUST[s.trust]}</span>}
        </h4>
        <div className="seg seg-switch" role="tablist" aria-label="View">
          <button type="button" role="tab" aria-selected={view === "edit"} className={cls("seg-btn", view === "edit" && "is-on")} onClick={() => setView("edit")}>
            {repo || (s && s.trust !== "approved") ? "Text" : "Edit"}
          </button>
          <button type="button" role="tab" aria-selected={view === "diff"} className={cls("seg-btn", view === "diff" && "is-on")} disabled={isNew} onClick={() => setView("diff")}>
            Diff
          </button>
        </div>
      </div>
      {s && s.trust !== "approved" && (
        <p className="hint">
          {s.trust === "changed"
            ? "This file changed outside Swan. It doesn't run until you approve it: a playbook can pre-approve commands, so read the changes first."
            : "A playbook from a project repo runs only once you approve each new version."}
        </p>
      )}
      {repo && <p className="hint mono small">{s?.path}</p>}
      {!src && !isNew && !error && <Spinner label="Loading the playbook" />}
      {view === "edit" && (src || isNew) && (
        <>
          <label className="sr-only" htmlFor={id}>
            {name}.ts
          </label>
          <textarea id={id} className="input mono pb-text" value={text} spellCheck={false} readOnly={repo || (s ? s.trust !== "approved" : false)} rows={22} onChange={(e) => setText(e.target.value)} />
        </>
      )}
      {view === "diff" && src && (before === after ? <p className="muted small">No changes.</p> : <DiffView oldText={before} newText={after} />)}
      {s?.errors.map((e) => (
        <p key={e} className="field-error">
          {e}
        </p>
      ))}
      {error && <p className="field-error">{error}</p>}
      <div className="row gap end">
        <button type="button" className="btn ghost" onClick={onClose}>
          {dirty ? "Discard" : "Close"}
        </button>
        {s && s.trust !== "approved" ? (
          <button type="button" className="btn primary" disabled={busy || s.errors.length > 0} onClick={() => void approve()}>
            Approve this version
          </button>
        ) : (
          !repo && (
            <button type="button" className="btn primary" disabled={busy || !dirty} onClick={() => void save()}>
              Save
            </button>
          )
        )}
      </div>
    </div>
  );
}

/** Settings › Automation › Playbooks: the persona's playbooks, an editor, and Run. */
export function PlaybooksSection({ personaId }: { personaId: string }) {
  const { state, actions } = useStore();
  const rev = state.playbooksRev[personaId] ?? 0;
  const { data, error, setData } = useLoad(() => api.playbooks(personaId), [personaId, rev]);
  const [editing, setEditing] = useState<{ name: string; isNew: boolean } | null>(null);
  const [newName, setNewName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const nameId = useId();
  if (editing)
    return (
      <Editor
        personaId={personaId}
        name={editing.name}
        isNew={editing.isNew}
        onClose={() => {
          setEditing(null);
          void api.playbooks(personaId).then(setData, () => {});
        }}
      />
    );
  const add = () => {
    const n = newName.trim();
    if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(n)) return setNameError("Lowercase letters, digits and dashes.");
    if (data?.some((p) => p.name === n)) return setNameError("There is one with that name.");
    setNameError(null);
    setNewName("");
    setEditing({ name: n, isNew: true });
  };
  const remove = async (p: PlaybookSummary) => {
    if (!window.confirm(`Delete the playbook ${p.name}? Runs of it already going keep their version.`)) return;
    try {
      await api.deletePlaybook(personaId, p.name);
      setData((data ?? []).filter((x) => x.name !== p.name));
    } catch (e) {
      actions.reportError(e, `Could not delete ${p.name}`);
    }
  };
  return (
    <>
      <p className="hint">
        Fixed procedures Swan runs step by step, the same way every time: commands, checks and agent steps in code. Their commands go through this persona's sandbox and rules. Agents start them with run_playbook.
      </p>
      {error && <p className="foot-error">{error}</p>}
      {!data && !error && <Spinner />}
      {data && data.length === 0 && <Empty title="No playbooks">Add one below, or put .ts files in a project's .swan/playbooks folder.</Empty>}
      {data && data.length > 0 && (
        <ul className="plain-list pb-list">
          {data.map((p) => (
            <li key={p.name} className="conn-card">
              <div className="row gap">
                <button type="button" className="link-btn grow pb-name" onClick={() => setEditing({ name: p.name, isNew: false })}>
                  {p.name}
                </button>
                <button type="button" className="btn sm" disabled={p.trust !== "approved" || p.errors.length > 0} onClick={() => actions.openRunDialog({ personaId, name: p.name })}>
                  Run…
                </button>
                {p.source === "persona" && (
                  <button type="button" className="btn sm ghost" aria-label={`Delete ${p.name}`} onClick={() => void remove(p)}>
                    Delete
                  </button>
                )}
              </div>
              <div className="small muted">
                {[p.description, p.source === "repo" ? "from a project repo" : "", p.on.length ? p.on.join(", ") : ""].filter(Boolean).join(" · ") || "No description"}
              </div>
              {p.trust !== "approved" && (
                <div className="small tone-attention">
                  {TRUST[p.trust]} ·{" "}
                  <button type="button" className="link-btn inline small" onClick={() => setEditing({ name: p.name, isNew: false })}>
                    Review
                  </button>
                </div>
              )}
              {p.errors.length > 0 && <div className="small tone-error">{p.errors[0]}</div>}
            </li>
          ))}
        </ul>
      )}
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <label className="sr-only" htmlFor={nameId}>
          New playbook's name
        </label>
        <input id={nameId} className="input sm" placeholder="new-playbook" value={newName} onChange={(e) => setNewName(e.target.value)} aria-invalid={!!nameError} />
        <button type="submit" className="btn sm" disabled={!newName.trim()}>
          Add
        </button>
      </form>
      {nameError && <p className="field-error">{nameError}</p>}
    </>
  );
}

/**
 * Workspace mode: the persona's file changed outside Swan. Its last approved settings stay in use
 * until you accept the change: an agent's command could have written it.
 */
export function OutsideChange({ personaId }: { personaId: string }) {
  const { state, actions } = useStore();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const flagged = state.personas.find((p) => p.id === personaId)?.changedOutside;
  const { data } = useLoad(() => (flagged ? api.personaOutsideChange(personaId) : Promise.resolve(null)), [personaId, flagged]);
  if (!flagged) return null;
  const settle = async (action: "accept" | "discard") => {
    setBusy(true);
    try {
      await api.settlePersonaChange(personaId, action, data?.hash);
      actions.toast("success", action === "accept" ? "Accepted: the persona uses the changed file now." : "Discarded: the file is back to the approved version.", "Persona file");
    } catch (e) {
      actions.reportError(e, "Could not settle the change");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="line-banner warn outside-change" role="status">
      <div className="grow">
        <p>This persona's file changed outside Swan. Its last approved settings stay in use until you review the change.</p>
        {open && data && <DiffView oldText={data.approved} newText={data.changed} />}
        <div className="row gap">
          <button type="button" className="btn sm" onClick={() => setOpen(!open)} aria-expanded={open}>
            {open ? "Hide the change" : "Review"}
          </button>
          {open && (
            <>
              <button type="button" className="btn sm primary" disabled={busy || !data} onClick={() => void settle("accept")}>
                Accept
              </button>
              <button type="button" className="btn sm ghost" disabled={busy} onClick={() => void settle("discard")}>
                Discard
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** The Automation group's summary for Playbooks. */
export function usePlaybookSummary(personaId: string): string {
  const { state } = useStore();
  const rev = state.playbooksRev[personaId] ?? 0;
  const { data } = useLoad(() => api.playbooks(personaId), [personaId, rev]);
  if (!data) return "";
  if (!data.length) return "None";
  const review = data.filter((p) => p.trust !== "approved").length;
  return review ? `${data.length} · ${review} to review` : String(data.length);
}
