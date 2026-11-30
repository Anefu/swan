import { useEffect, useId } from "react";
import { planVisible, type SessionSummary } from "@ph/shared";
import { isWorking } from "../status";
import { useStore } from "../store";
import { cls } from "../util";
import { IconCheck, IconChevronDown, IconChevronRight } from "./icons";
import { Spinner } from "./ui";

/** ⌃T shows or hides the plan; remembered. */
export function usePlanShortcut() {
  const { actions } = useStore();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "t") {
        e.preventDefault();
        actions.setUiPrefs({ planOpen: !actions.getState().ui.planOpen });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [actions]);
}

/**
 * The steps of the task at hand, above the message box: the agent's plan tool sets them (a playbook
 * run will too). Shown only from three steps, while something is left to do or the agent works.
 */
export function PlanList({ session }: { session: SessionSummary | null }) {
  const { state, actions } = useStore();
  const id = useId();
  const plan = session?.plan;
  const working = isWorking(session);
  if (!plan || !planVisible(plan, working)) return null;
  const open = state.ui.planOpen;
  const done = plan.steps.filter((s) => s.status === "done").length;
  return (
    <section className="plan" aria-label={plan.title ? `Playbook ${plan.title}` : "Plan"}>
      <button type="button" className="plan-head" aria-expanded={open} aria-controls={id} onClick={() => actions.setUiPrefs({ planOpen: !open })}>
        <span className="strong">{plan.title ?? "Plan"}</span>
        <span className="muted">
          {done} of {plan.steps.length}
        </span>
        <span className="grow" />
        <span className="small muted">⌃T</span>
        {open ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
      </button>
      {open && (
        <ol className="plan-steps" id={id}>
          {plan.steps.map((s, i) => (
            <li key={i} className={cls("plan-step", `is-${s.status}`)}>
              <span className="plan-mark" aria-hidden="true">
                {s.status === "done" ? <IconCheck size={13} /> : s.status === "in_progress" ? working ? <Spinner size={11} /> : <span className="plan-dot is-on" /> : <span className="plan-dot" />}
              </span>
              <span className="sr-only">{s.status === "done" ? "Done: " : s.status === "in_progress" ? "In progress: " : "To do: "}</span>
              <span className="plan-text">{s.text}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
