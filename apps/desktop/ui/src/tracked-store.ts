import { useMemo, useRef, useSyncExternalStore } from "react";

export interface ReducerStore<S, A> {
  get(): S;
  dispatch(a: A): void;
  subscribe(fn: () => void): () => void;
}

/** A reducer outside React: the state is current as soon as dispatch returns. */
export function createReducerStore<S, A>(reducer: (s: S, a: A) => S, initial: S): ReducerStore<S, A> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    dispatch(a) {
      const next = reducer(state, a);
      if (next === state) return;
      state = next;
      for (const fn of [...listeners]) fn();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
  };
}

/** `prev` while every key still has the value that was read, else `next`. */
export function pickSnapshot<S extends object>(prev: S, next: S, read: ReadonlyMap<PropertyKey, unknown>): S {
  if (prev === next) return prev;
  for (const [k, v] of read) if (next[k as keyof S] !== v) return next;
  return prev;
}

/**
 * The store's state, re-rendering the component only when a top-level key it has read changes: typing
 * in the message box must not redraw the conversation. Reads always give the current value, so event
 * handlers never see an old one.
 */
export function useTrackedState<S extends object>(store: Pick<ReducerStore<S, never>, "get" | "subscribe">): S {
  const read = useRef<Map<PropertyKey, unknown>>(null);
  read.current ??= new Map();
  const last = useRef<S>(null);
  const snapshot = useSyncExternalStore(store.subscribe, () => (last.current = pickSnapshot(last.current ?? store.get(), store.get(), read.current!)));
  return useMemo(() => {
    return new Proxy(snapshot, {
      get(_t, k) {
        const v = store.get()[k as keyof S];
        read.current!.set(k, v);
        return v;
      },
    });
  }, [store, snapshot]);
}
