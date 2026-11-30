import { useSyncExternalStore } from "react";
import { LIVE_OUTPUT_MAX, type LiveOutput } from "@ph/shared";

/**
 * Output of the commands running now, by tool call id. Kept outside the app's state so a command
 * printing fast re-renders only the rows that show it, not the conversation.
 */
const outputs = new Map<string, LiveOutput>();
const listeners = new Map<string, Set<() => void>>();

function changed(id: string) {
  for (const fn of listeners.get(id) ?? []) fn();
}

/** New output from `item.output`: appended, keeping the last LIVE_OUTPUT_MAX characters as the server does. */
export function appendLive(id: string, text: string, dropped: number) {
  const cur = outputs.get(id)?.text ?? "";
  const next = cur + text;
  outputs.set(id, { text: next.length > LIVE_OUTPUT_MAX ? next.slice(-LIVE_OUTPUT_MAX) : next, dropped });
  changed(id);
}

/** A conversation's snapshot: what it says is running replaces what we had for those calls. */
export function setLive(live: Record<string, LiveOutput>, itemIds: Iterable<string>) {
  for (const id of itemIds) {
    if (live[id]) outputs.set(id, live[id]);
    else if (outputs.delete(id)) changed(id);
  }
  for (const id of Object.keys(live)) changed(id);
}

/** The call ended: its result takes over. */
export function dropLive(id: string) {
  if (outputs.delete(id)) changed(id);
}

export function peekLive(id: string): LiveOutput | null {
  return outputs.get(id) ?? null;
}

export function useLiveOutput(id: string): LiveOutput | null {
  return useSyncExternalStore(
    (fn) => {
      let set = listeners.get(id);
      if (!set) listeners.set(id, (set = new Set()));
      set.add(fn);
      return () => {
        set.delete(fn);
        if (!set.size) listeners.delete(id);
      };
    },
    () => outputs.get(id) ?? null,
  );
}
