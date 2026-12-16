// Reactions on a comment: each emoji with its count (yours pressed), and a small picker of eight common ones.
// The picker is a menu: ← → Home End move, Enter picks, Escape or a click elsewhere closes it.

import { useEffect, useRef, type KeyboardEvent } from "react";
import type { Reaction } from "../../../data/types";
import { cx } from "./ctx";

export const COMMON_EMOJI = ["👍", "❤️", "🎉", "😄", "👀", "🙏", "✅", "🤔"] as const;

const said = (r: Reaction) => `${r.emoji} ${r.count}${r.mine ? ", including you" : ""}`;

export function Reactions({ list, canReact, onToggle }: { list: Reaction[]; canReact: boolean; onToggle(emoji: string): void }) {
  return (
    <div className="cm-reactions" role="group" aria-label="Reactions">
      {list.map((r) =>
        canReact ? (
          <button key={r.emoji} type="button" className={cx("cm-react", r.mine && "mine")} aria-pressed={r.mine} aria-label={said(r)} onClick={() => onToggle(r.emoji)}>
            <span aria-hidden>{r.emoji}</span>
            <span className="cm-react-n" aria-hidden>{r.count}</span>
          </button>
        ) : (
          <span key={r.emoji} className={cx("cm-react", "static", r.mine && "mine")} role="img" aria-label={said(r)}>
            <span aria-hidden>{r.emoji}</span>
            <span className="cm-react-n" aria-hidden>{r.count}</span>
          </span>
        ),
      )}
    </div>
  );
}

function moveFocus(e: KeyboardEvent<HTMLDivElement>, items: HTMLElement[]) {
  const i = items.indexOf(document.activeElement as HTMLElement);
  const last = items.length - 1;
  const to = e.key === "ArrowRight" || e.key === "ArrowDown" ? (i + 1) % items.length : e.key === "ArrowLeft" || e.key === "ArrowUp" ? (i + last) % items.length : e.key === "Home" ? 0 : e.key === "End" ? last : -1;
  if (to < 0) return false;
  items[to]?.focus();
  return true;
}

export function ReactionPicker({ onPick, onClose }: { onPick(emoji: string): void; onClose(): void }) {
  const box = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(document.activeElement);
  const close = useRef(onClose);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  close.current = onClose;
  useEffect(() => {
    box.current?.querySelector<HTMLElement>("button")?.focus();
    const out = (e: MouseEvent) => !box.current?.contains(e.target as Node) && !(opener.current as HTMLElement | null)?.contains(e.target as Node) && close.current();
    document.addEventListener("mousedown", out);
    return () => document.removeEventListener("mousedown", out);
  }, []);
  const shut = () => {
    onClose();
    (opener.current as HTMLElement | null)?.focus?.();
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      shut();
    } else if (moveFocus(e, [...(box.current?.querySelectorAll<HTMLElement>("button") ?? [])])) e.preventDefault();
  };
  return (
    <div ref={box} className="cm-picker" data-os-popover="" role="menu" aria-label="Add a reaction" aria-orientation="horizontal" onKeyDown={onKey}>
      {COMMON_EMOJI.map((e) => (
        <button key={e} type="button" role="menuitem" className="cm-pick" aria-label={`React with ${e}`} onClick={() => (onPick(e), (opener.current as HTMLElement | null)?.focus?.())}>
          {e}
        </button>
      ))}
    </div>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
