// The Docs column's rows, drawn like the Apps rows (.tab): each is a real link (⌘/middle-click opens a browser
// tab on the web), a plain click opens the view in place. Memoised: their props are primitives plus `onOpen`.

import { memo, useEffect, useMemo, type PointerEvent, type ReactNode } from "react";
import { User, type LucideIcon } from "lucide-react";
import type { PageRef } from "../../host/omega";
import { docsHref, docsRef, isPlainClick } from "../nav";
import { PageGlyph, Restricted } from "../ui";
import type { Open } from "./here";
import { cancelWarm, warmOnPress, warmSoon } from "./tree/prefetch";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

/** A space's mark: its emoji, a person for a personal space, else its first letter on a quiet tile. */
export function SpaceMark({ icon, name, personal, size = 18 }: { icon?: string | null; name: string; personal?: boolean; size?: number }) {
  const style = { width: size, height: size };
  if (icon) return <span className="docs-mark emoji" style={{ ...style, fontSize: size - 3 }} aria-hidden>{icon}</span>;
  if (personal) return <span className="docs-mark" style={style} aria-hidden><User size={size - 6} /></span>;
  const letter = (name.trim()[0] ?? "?").toUpperCase();
  return <span className="docs-mark" style={{ ...style, fontSize: Math.round(size * 0.58) }} aria-hidden>{letter}</span>;
}

/** On pointer enter: the full text as the row's tooltip only while its label is cut off (measured now, not cached). */
export function tipWhenCut(row: HTMLElement, label: Element | null, full: string) {
  if (label && label.scrollWidth > label.clientWidth) row.title = full;
  else row.removeAttribute("title");
}

interface LinkProps {
  to: PageRef;
  /** Warm the page while the pointer or focus rests on the row (as the tree does). */
  warm?: string;
  on: boolean;
  /** The page in front, shown lit elsewhere (the tree): bold words, not the sheet. */
  via?: boolean;
  onOpen: Open;
  className?: string;
  /** The full words, shown as a tooltip after the hover delay only when the label is cut off. */
  tip?: string;
  children: ReactNode;
}

export function RowLink({ to, on, via, warm, onOpen, className, tip, children }: LinkProps) {
  // A row that goes while its warm-up waits takes the wait with it (no prefetch for a sidebar that's gone).
  useEffect(() => (warm ? () => cancelWarm(warm) : undefined), [warm]);
  const enter = (e: PointerEvent<HTMLAnchorElement>) => {
    if (tip) tipWhenCut(e.currentTarget, e.currentTarget.querySelector(".tt"), tip);
    if (warm) warmSoon(warm);
  };
  return (
    <a
      className={cx("tab docs-row", on && "on", via && !on && "via", className)}
      href={docsHref(to)}
      data-own-click
      aria-current={on || via ? "page" : undefined}
      onPointerEnter={enter}
      onPointerLeave={warm ? () => cancelWarm(warm) : undefined}
      onPointerDown={warm ? (e) => warmOnPress(warm, e.pointerType) : undefined}
      onFocus={warm ? () => warmSoon(warm) : undefined}
      onBlur={warm ? () => cancelWarm(warm) : undefined}
      onClick={(e) => {
        if (!isPlainClick(e)) return;
        e.preventDefault();
        onOpen(to);
      }}
    >
      {children}
    </a>
  );
}

/** A Docs view of its own: Docs home, Templates, Trash. */
export const ViewRow = memo(function ViewRow({ kind, ds, label, icon: Glyph, on, onOpen }: { kind: "home" | "templates" | "trash"; ds?: string | null; label: string; icon: LucideIcon; on: boolean; onOpen: Open }) {
  const to = useMemo(() => (kind === "home" ? docsRef.home() : docsRef[kind](ds)), [kind, ds]);
  return (
    <RowLink to={to} on={on} onOpen={onOpen}>
      <Glyph size={15} className="ti" aria-hidden />
      <span className="tt">{label}</span>
    </RowLink>
  );
});

export interface PageRowProps {
  id: string;
  space: string;
  title: string;
  icon: string | null;
  restricted?: boolean;
  /** A quiet word on the right (the page's space when it isn't the one shown). */
  note?: string | null;
  on: boolean;
  via?: boolean;
  onOpen: Open;
}

/** A page (Starred, Recent): its emoji or glyph, its title ("Untitled" when empty), hover warms it. */
export const PageRow = memo(function PageRow({ id, space, title, icon, restricted, note, on, via, onOpen }: PageRowProps) {
  const to = useMemo(() => docsRef.page(space, id), [space, id]);
  const name = title.trim() || "Untitled";
  return (
    <RowLink to={to} on={on} via={via} warm={id} onOpen={onOpen} tip={note ? `${name} · ${note}` : name} className={cx(!title.trim() && "untitled")}>
      <PageGlyph icon={icon} className="ti" />
      <span className="tt">{name}</span>
      {restricted && <Restricted size={11} />}
      {note && (
        <span className="docs-row-note">
          <span className="sr-only">, in </span>
          {note}
        </span>
      )}
    </RowLink>
  );
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
