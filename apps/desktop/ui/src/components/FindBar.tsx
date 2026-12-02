import { useEffect, useRef, useState, type RefObject } from "react";
import { IconChevronDown, IconX } from "./icons";

type Hl = { add(r: Range): void; clear(): void; size: number };
type HighlightRegistry = { set(name: string, h: Hl): void; delete(name: string): void };
const registry = (): HighlightRegistry | null => (globalThis as unknown as { CSS?: { highlights?: HighlightRegistry } }).CSS?.highlights ?? null;
const newHighlight = (): Hl | null => {
  const H = (globalThis as unknown as { Highlight?: new () => Hl }).Highlight;
  return H ? new H() : null;
};

/** Text ranges matching the query (case-insensitive) in the element's visible text. */
function findRanges(root: HTMLElement, query: string): Range[] {
  const q = query.toLowerCase();
  if (!q) return [];
  const out: Range[] = [];
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => {
      const el = n.parentElement;
      if (!el || el.closest(".sr-only, .msg-actions, button, [aria-hidden=true]")) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const text = (n.textContent ?? "").toLowerCase();
    for (let i = text.indexOf(q); i >= 0 && out.length < 2000; i = text.indexOf(q, i + q.length)) {
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + q.length);
      out.push(r);
    }
  }
  return out;
}

/**
 * ⌘F: find text in the conversation, with a count and next/previous. Matches are painted with the
 * CSS Custom Highlight API, so the messages' DOM is never changed.
 */
export function FindBar({ root, scroller, onClose }: { root: RefObject<HTMLElement | null>; scroller: RefObject<HTMLElement | null>; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [count, setCount] = useState(0);
  const [index, setIndex] = useState(0);
  const ranges = useRef<Range[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const [rev, setRev] = useState(0);

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  // New messages and expanded lines change the text: search again shortly after.
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    let t = 0;
    const mo = new MutationObserver(() => {
      window.clearTimeout(t);
      t = window.setTimeout(() => setRev((n) => n + 1), 250);
    });
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      mo.disconnect();
      window.clearTimeout(t);
    };
  }, [root]);

  useEffect(() => {
    const el = root.current;
    if (!el) return;
    ranges.current = findRanges(el, query);
    setCount(ranges.current.length);
    setIndex((i) => (i < ranges.current.length ? i : 0));
  }, [query, rev, root]);

  useEffect(() => {
    const reg = registry();
    const all = newHighlight();
    const cur = newHighlight();
    if (!reg || !all || !cur) return;
    ranges.current.forEach((r, i) => (i === index ? cur : all).add(r));
    reg.set("find", all);
    reg.set("find-current", cur);
    return () => {
      reg.delete("find");
      reg.delete("find-current");
    };
  }, [count, index, query, rev]);

  const go = (i: number) => {
    const n = ranges.current.length;
    if (!n) return;
    const next = ((i % n) + n) % n;
    setIndex(next);
    const r = ranges.current[next]!;
    const box = r.getBoundingClientRect();
    const sc = scroller.current;
    if (!sc) return;
    const view = sc.getBoundingClientRect();
    if (box.top < view.top + 60 || box.bottom > view.bottom - 60) sc.scrollBy({ top: box.top - view.top - view.height / 3, behavior: "smooth" });
  };

  useEffect(() => {
    if (ranges.current.length) go(0);
  }, [query]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div role="search" className="popover find-bar">
      <label className="sr-only" htmlFor="find-input">
        Find in conversation
      </label>
      <input
        id="find-input"
        ref={input}
        value={query}
        placeholder="Find"
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => {
          setQuery(e.target.value);
          setIndex(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            go(index + (e.shiftKey ? -1 : 1));
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }
        }}
      />
      <span className="small muted find-count" aria-live="polite">
        {query ? (count ? `${index + 1} of ${count}` : "No matches") : ""}
      </span>
      <button type="button" className="icon-btn sm" aria-label="Previous match" disabled={!count} onClick={() => go(index - 1)}>
        <IconChevronDown size={15} className="rot180" />
      </button>
      <button type="button" className="icon-btn sm" aria-label="Next match" disabled={!count} onClick={() => go(index + 1)}>
        <IconChevronDown size={15} />
      </button>
      <button type="button" className="icon-btn sm" aria-label="Close find" onClick={onClose}>
        <IconX size={14} />
      </button>
    </div>
  );
}

/** ⌥↑ / ⌥↓: scroll to the previous or next message you sent. */
export function jumpToPrompt(root: HTMLElement, scroller: HTMLElement, dir: "up" | "down"): boolean {
  const view = scroller.getBoundingClientRect();
  const prompts = [...root.querySelectorAll<HTMLElement>(".msg-user")];
  const anchor = view.top + 16; // where a jump puts a prompt, so the next one goes past it
  const target =
    dir === "up"
      ? [...prompts].reverse().find((p) => p.getBoundingClientRect().top < anchor - 4)
      : prompts.find((p) => p.getBoundingClientRect().top > anchor + 4);
  if (!target) return false;
  scroller.scrollBy({ top: target.getBoundingClientRect().top - view.top - 16, behavior: "smooth" });
  target.classList.add("flash");
  window.setTimeout(() => target.classList.remove("flash"), 1200);
  return true;
}
