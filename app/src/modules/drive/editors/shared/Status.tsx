// Two quiet things in the frame's bar.
// The room's status word, said exactly as a Docs page says it (src/live/status.ts).
// And the faces of who else is in the file, each with a dot in their caret colour.
import { useCallback, useSyncExternalStore } from "react";

import { Avatar, Icon } from "../../../../ui";
import type { LiveState } from "../../../../live/provider";
import type { LiveDoc } from "../../../../live/rooms";
import type { Present } from "../../../../live/presence";
import { liveWord, NO_NETWORK_TIP, NOT_SAVED_TIP, OFFLINE_TIP, SAVING_WORD, UNCONFIRMED_TIP } from "../../../../live/status";
import { NO_ACCESS, NOT_FOUND, SIGNED_OUT, TOO_MANY } from "../../../../live/codes";

const noNetwork = () => typeof navigator !== "undefined" && navigator.onLine === false;

/** Why a file's room shut, in plain words. */
export const GONE_WORDS: Readonly<Record<number, string>> = {
  [SIGNED_OUT]: "Your sign-in ended. Sign in again to keep editing.",
  [NO_ACCESS]: "You no longer have access to this file.",
  [NOT_FOUND]: "This file was moved to the trash or deleted.",
};

const TOO_MANY_TIP = "This file is open in too many of your tabs or windows. Close one and this tab connects again by itself; edits made here are kept until then.";

/** The status word: Saving, Saved, Not saved, Offline, or why the room is closed. Nothing for a viewer. */
export function SavedWord({ state, canEdit }: { state: LiveState | null; canEdit: boolean }) {
  const word = liveWord(state, canEdit);
  if (word === "level") return null;
  if (word === "gone") {
    const why = state?.gone !== null && state?.gone !== undefined ? GONE_WORDS[state.gone] : undefined;
    return why ? (
      <span className="dfr-status dfr-status--warn" role="status">
        {why}
      </span>
    ) : null;
  }
  if (word === "busy") {
    return (
      <span className="dfr-status dfr-status--warn" role="status" title={TOO_MANY_TIP}>
        Open in too many tabs{state?.unsent ? ", edits kept here" : ""}
      </span>
    );
  }
  if (word === "offline") {
    return (
      <span className="dfr-status dfr-status--warn" role="status" title={OFFLINE_TIP}>
        Offline{state?.unsent ? ", edits saved here" : ""}
      </span>
    );
  }
  const saving = state?.saving;
  if (!saving) return null;
  const bad = saving === "behind" || saving === "lost";
  const tip = bad ? (noNetwork() ? NO_NETWORK_TIP : NOT_SAVED_TIP) : saving === "unknown" ? UNCONFIRMED_TIP : undefined;
  return (
    <span className={bad ? "dfr-status dfr-status--warn" : "dfr-status"} role="status" title={tip}>
      {SAVING_WORD[saving]}
    </span>
  );
}

/**
 * The status word, following the room by itself.
 * A keystroke's Saving and Saved re-render this word only, not the frame or the editor.
 */
export function RoomSavedWord({ live, canEdit, refused = false }: { live: LiveDoc | null; canEdit: boolean; refused?: boolean }) {
  const subscribe = useCallback((changed: () => void) => (live ? live.onChange(changed) : () => undefined), [live]);
  const state = useSyncExternalStore(subscribe, () => live?.provider.current ?? null);
  // The server answers but does not let the room in (refusal.ts): not the network, so not "Offline".
  if (refused && state?.status !== "live") {
    return (
      <span className="dfr-status dfr-status--warn" role="status" data-word="refused">
        Not connected
      </span>
    );
  }
  return <SavedWord state={state} canEdit={canEdit} />;
}

/** A busy room's code (4429) is not a shut room: it keeps trying. */
export const isBusy = (state: LiveState | null): boolean => state?.busy === true || state?.gone === TOO_MANY;

const SHOWN = 4;
const SHOWN_COMPACT = 2;

/** "Ada Example · editing", "Ada Example (agent)". */
const said = (person: Present) => `${person.agent && !person.solo ? `${person.agent} (agent) for ` : ""}${person.name}${person.solo ? " (agent)" : ""} · ${person.mode}`;

export function Faces({ people, compact }: { people: readonly Present[]; compact: boolean }) {
  if (!people.length) return null;
  const shown = people.slice(0, compact ? SHOWN_COMPACT : SHOWN);
  const more = people.length - shown.length;
  const all = people.map(said).join(", ");
  return (
    <span className="dfr-faces" role="group" aria-label={`Here now: ${all}`} title={all}>
      {shown.map((person) => (
        <span key={person.key} className="dfr-face" title={said(person)}>
          {person.solo ? (
            <span className="dfr-face__agent" aria-label={said(person)}>
              <Icon name="command" size={12} />
            </span>
          ) : (
            <Avatar name={person.name} src={`/api/v1/people/${encodeURIComponent(person.id)}/photo`} size={24} />
          )}
          <span className="dfr-face__dot" style={{ background: person.color }} aria-hidden="true" />
        </span>
      ))}
      {more > 0 ? <span className="dfr-faces__more">+{more}</span> : null}
    </span>
  );
}
