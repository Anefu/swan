import { useMemo } from "react";
import type { Effort, ModelChoice, ModelOption } from "@ph/shared";
import { useStore } from "../store";
import { ALL_EFFORTS, EFFORT_LABEL } from "../util";

const SEP = "\u0001";

/** A model and its effort: below the message box for the open conversation, in the settings for the persona. */
export function ModelPicker({
  value,
  onChange,
  disabled,
  title,
}: {
  value: ModelChoice;
  onChange: (m: ModelChoice) => void;
  disabled?: boolean;
  title: string;
}) {
  const { state } = useStore();
  const current = state.models?.find((m) => m.provider === value.provider && m.id === value.id) ?? null;
  const groups = useMemo(() => {
    const g = new Map<string, ModelOption[]>();
    for (const m of state.models ?? []) {
      const list = g.get(m.provider) ?? [];
      list.push(m);
      g.set(m.provider, list);
    }
    return [...g.entries()];
  }, [state.models]);
  const efforts: Effort[] = current ? current.efforts : state.models ? [] : value.effort ? ALL_EFFORTS : [];

  return (
    <>
      <label className="mini-select">
        <span className="sr-only">Model</span>
        <select
          value={`${value.provider}${SEP}${value.id}`}
          disabled={disabled || !state.models}
          title={state.models ? title : "Model list unavailable"}
          onChange={(e) => {
            const [provider, id] = e.target.value.split(SEP) as [string, string];
            const next = state.models?.find((m) => m.provider === provider && m.id === id);
            const effort = value.effort && next?.efforts.includes(value.effort) ? value.effort : undefined;
            onChange({ provider, id, ...(effort ? { effort } : {}) });
          }}
        >
          {!current && <option value={`${value.provider}${SEP}${value.id}`}>{value.id || "Choose a model"}</option>}
          {groups.map(([provider, list]) => (
            <optgroup key={provider} label={provider}>
              {list.map((m) => (
                <option key={m.id} value={`${m.provider}${SEP}${m.id}`} disabled={!m.ready && m !== current}>
                  {m.label}
                  {m.preview ? " · Preview" : ""}
                  {!m.ready ? " · needs key" : ""}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      {efforts.length > 0 && (
        <label className="mini-select">
          <span className="sr-only">Effort</span>
          <select
            value={value.effort ?? ""}
            disabled={disabled}
            title={title}
            onChange={(e) => {
              const effort = e.target.value as Effort | "";
              onChange({ provider: value.provider, id: value.id, ...(effort ? { effort } : {}) });
            }}
          >
            {!value.effort && <option value="">Effort: default</option>}
            {efforts.map((ef) => (
              <option key={ef} value={ef}>
                Effort: {EFFORT_LABEL[ef]}
              </option>
            ))}
          </select>
        </label>
      )}
    </>
  );
}
