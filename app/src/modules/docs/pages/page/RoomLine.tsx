// Why the page went read-only when the room said so (CONTRACT §6 close codes), and the edits it never took: a
// status line with a glyph (no tinted box). Unsaved edits live for this tab only; Copy keeps their text.

import { useEffect, useMemo, useState } from "react";
import { CloudOff, Gauge, Lock } from "lucide-react";
import { isDesktop } from "../../host/omega";
import { writeClipboard } from "../../host/shell";
import type { LiveDoc } from "../../data/liveDoc";
import type { LiveState } from "../../data/live";
import { fullWords, GONE_ASKED_404, refusedWords, TERMINAL } from "../../data/liveCodes";
import type { UnsentChanges } from "../../editor/unsent";
import { atLeast, type Level } from "../../data/types";
import { liveLayer } from "./liveLayer";
import { useRoomState } from "../../../../live/roomState";

/** The blocks with edits the room is known not to hold, their text for Copy. */
export interface Unsent {
  count: number;
  text: string;
  /** Why it wasn't sent, when the copy's document was replaced (else the room line's reason). */
  why?: string;
}

/** What this window holds that the room does not (editor/unsent: inserts, and deletions against the room's set). */
export function unsentOf(live: LiveDoc | null): Unsent | null {
  const server = live?.provider.serverState();
  const layer = liveLayer();
  if (!live || !server || !layer) return null;
  const u: UnsentChanges = layer.unsentChanges(live.doc, server);
  return u.unsent ? { count: Math.max(1, u.blocks), text: u.text } : null;
}

/** The edits the room is known not to hold, once the page is read-only (null when there are none). */
export function useUnsaved(live: LiveDoc | null, state: LiveState | null): Unsent | null {
  // A copy this open couldn't send (no edit access now, 4403/4404) offers its text the same way.
  return useMemo(() => (state?.readOnly || state?.saving === "lost" ? unsentOf(live) : null) ?? live?.kept() ?? null, [live, state]);
}

const LEVEL_WORD: Partial<Record<Level, string>> = { view: "view", comment: "comment" };

const LOST = "Omega Star couldn't save them. Copy them, then reload the page.";

function why(gone: number | null, level: Level, asked = false, lost = false, refused?: string): string | null {
  if (gone === 4404 && asked) return GONE_ASKED_404;
  if (gone === null && refused !== undefined) return refusedWords(refused);
  if (gone === null && lost && atLeast(level, "edit")) return LOST;
  if (gone !== null) return TERMINAL.get(gone) ?? null;
  const word = LEVEL_WORD[level];
  return word ? `Your access is now ${word}.` : null;
}

/** "3 changes not saved, your access is now view." / "1 change not saved: you no longer have access to this page." */
export function unsavedLine(n: number, gone: number | null, reason: string | null): string {
  const head = `${n} ${n === 1 ? "change" : "changes"} not saved`;
  if (!reason) return `${head}.`;
  const access = gone === null && reason.startsWith("Your access");
  return `${head}${access ? "," : ":"} ${/^(You|Your|This) /.test(reason) ? reason.charAt(0).toLowerCase() + reason.slice(1) : reason}`;
}

function signIn() {
  if (isDesktop) return void dispatchEvent(new CustomEvent("omega:open-settings", { detail: { section: "account" }, cancelable: true }));
  location.assign(`/auth/login?next=${encodeURIComponent(location.pathname + location.search + location.hash)}`);
}

export function RoomLine({ live, state: given, level }: { live: LiveDoc | null; state: LiveState | null; level: Level }) {
  // The line follows the room itself: a keystroke's Saving and Saved never render the page for it.
  const state = useRoomState(live) ?? given;
  const unsaved = useUnsaved(live, state);
  const gone = state?.gone ?? null;
  // Signed in again elsewhere (settings, another tab): coming back to this window tries the room once.
  useEffect(() => {
    if (gone !== 4401 || !live) return;
    const again = () => live.provider.retry();
    addEventListener("focus", again);
    return () => removeEventListener("focus", again);
  }, [gone, live]);
  const reason = unsaved?.why ?? why(gone, level, state?.goneAsked, state?.saving === "lost", state?.refused);
  if (!unsaved && gone === null) return state?.full && !state.refused ? <FullLine {...state.full} /> : null;
  return (
    <p className="dx-notice dx-room-line" role="status">
      {gone !== null ? <Lock size={14} aria-hidden /> : <CloudOff size={14} aria-hidden />}
      <span>{unsaved ? unsavedLine(unsaved.count, gone, reason) : reason}</span>
      {unsaved?.text && <CopyUnsaved text={unsaved.text} />}
      {gone === 4401 && (
        <button type="button" className="btn ghost" onClick={signIn}>
          Sign in
        </button>
      )}
    </p>
  );
}

/** The room's warning past 75 % of what a page may store: words only, no box. */
function FullLine({ bytes, limit }: { bytes: number; limit: number }) {
  return (
    <p className="dx-notice dx-room-line" role="status">
      <Gauge size={14} aria-hidden />
      <span>{fullWords(bytes, limit)}</span>
    </p>
  );
}

export function CopyUnsaved({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  const copy = () => void writeClipboard(text).then((ok) => setDone(!!ok));
  return (
    <button type="button" className="btn ghost" onClick={copy}>
      {done ? "Copied" : label}
    </button>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
