// One line in the tree, right under the row it is about: a question before a move or trash that matters, a refusal
// in people's words, or "done" with Undo. Neutral: a small glyph and the status word's colour, never a tinted box.

import { lazy, Suspense, useEffect, useId, useLayoutEffect, useRef, type KeyboardEvent, type RefObject } from "react";
import { CircleAlert, X } from "lucide-react";

export type Notice =
  | { kind: "ask"; after: string | null; text: string; yes: string; danger?: boolean; onYes(): void }
  | { kind: "error"; after: string | null; word: string; detail: string }
  | { kind: "done"; after: string | null; text: string; action?: { label: string; run(): void }; stay?: boolean };

const QUIET_MS = 10_000;

/** A move or restore by a non-admin: the server answers `access_pinned` when the page kept its old access. */
export type Pinned = { access_pinned?: boolean };
export const isPinned = (r: unknown) => !!(r as Pinned | null)?.access_pinned;

/** Said under the row until dismissed: who can see it didn't follow the new place; Share shows who that is. */
export const pinnedNotice = (after: string | null, share: () => void): Notice => ({ kind: "done", after, text: "Access kept as it was.", stay: true, action: { label: "Share", run: share } });

const ShareDialog = lazy(() => import("../../share/ShareDialog").then((m) => ({ default: m.PageShareDialog })));

/** The tree hosts the page's Share dialog itself (no navigation); its code loads only when asked for. */
export function ShareFor({ id, onClose }: { id: string; onClose(): void }) {
  return (
    <Suspense fallback={null}>
      <ShareDialog pageId={id} onClose={onClose} />
    </Suspense>
  );
}

interface Props {
  notice: Notice;
  depth: number;
  /** CSS `top` of the notice inside the rows. */
  top: string;
  onClose(): void;
  onHeight(px: number): void;
}

export function NoticeRow({ notice, depth, top, onClose, onHeight }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const yes = useRef<HTMLButtonElement>(null);
  const textId = useId();
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  useLayoutEffect(() => onHeight(ref.current?.offsetHeight ?? 0), [notice, onHeight]);
  useEffect(() => {
    if (notice.kind === "ask") return void yes.current?.focus({ preventScroll: true });
    if (notice.kind === "done" && notice.stay) return;
    const t = setTimeout(onClose, QUIET_MS);
    return () => clearTimeout(t);
  }, [notice, onClose]);
  const key = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
  };
  return (
    <div ref={ref} className={`pt-note ${notice.kind}`} style={{ top, ["--d" as string]: depth }} role={notice.kind === "error" ? "alert" : notice.kind === "done" ? "status" : "group"} aria-labelledby={notice.kind === "ask" ? textId : undefined} onKeyDown={key}>
      <Body notice={notice} yes={yes} textId={textId} onClose={onClose} />
    </div>
  );
}

function Body({ notice, yes, textId, onClose }: { notice: Notice; yes: RefObject<HTMLButtonElement | null>; textId: string; onClose(): void }) {
  if (notice.kind === "ask")
    return (
      <>
        <p className="pt-note-text" id={textId}>{notice.text}</p>
        <div className="pt-note-actions">
          <button ref={yes} type="button" className={`btn${notice.danger ? " danger solid" : " primary"}`} onClick={() => (onClose(), notice.onYes())}>{notice.yes}</button>
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
        </div>
      </>
    );
  return (
    <div className="pt-note-line">
      <p className="pt-note-text">
        {notice.kind === "error" ? <><CircleAlert size={12} className="pt-note-glyph" aria-hidden /><span className="pt-note-word">{notice.word}</span> {notice.detail}</> : notice.text}
      </p>
      {notice.kind === "done" && notice.action && <button type="button" className="btn ghost" onClick={() => (onClose(), notice.action!.run())}>{notice.action.label}</button>}
      <button type="button" className="pt-note-x" aria-label="Dismiss" title="Dismiss" onClick={onClose}><X size={12} aria-hidden /></button>
    </div>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
