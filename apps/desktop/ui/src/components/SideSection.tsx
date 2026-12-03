import { type ReactNode, useId } from "react";
import { useStore } from "../store";
import { cls } from "../util";
import { IconChevronRight, IconPlus, IconShield } from "./icons";

/** The mark of what can't go on without you, as at the top right. A row says so in its own label. */
export const NeedsYou = ({ label }: { label?: string }) => (
  <span className="conv-needs" {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}>
    <IconShield size={15} />
  </span>
);

/** A part of the pane on the left: its name, which folds it, and a way to add to it. A search shows what it found. */
export function SideSection({
  id,
  title,
  waiting = 0,
  query,
  add,
  children,
}: {
  id: "goals" | "conversations";
  title: string;
  waiting?: number;
  query: string;
  add?: { label: string; keys: string; run: () => void };
  children: ReactNode;
}) {
  const { state, actions } = useStore();
  const { folded } = state.ui;
  const open = !!query || !folded[id];
  const bodyId = useId();
  return (
    <section className="side-section" aria-label={title}>
      <div className="side-head">
        <h2>
          <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={() => actions.setUiPrefs({ folded: { ...folded, [id]: !folded[id] } })}>
            {title}
            {!open && waiting > 0 && <NeedsYou label={`${waiting} need you`} />}
            <IconChevronRight size={13} className={cls("goal-chev", open && "is-open")} />
          </button>
        </h2>
        {add && (
          <button type="button" className="icon-btn sm" aria-label={add.label} title={`${add.label} (${add.keys})`} onClick={add.run}>
            <IconPlus size={15} />
          </button>
        )}
      </div>
      <div id={bodyId} hidden={!open}>
        {open && children}
      </div>
    </section>
  );
}
