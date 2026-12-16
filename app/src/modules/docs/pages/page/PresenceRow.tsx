// Who else is on the page, in the header: up to eight faces (photo or initials, a dot in their caret colour), then
// "+N" for the full list. A click jumps to that person's caret; a double-click, or Follow in the list, follows it.

import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { Popover } from "../../shell/sidebar/Popover";
import { Bot } from "lucide-react";
import { Avatar, WriterMark } from "../../shell/ui";
import type { Present } from "./presence";

/** The editor's multiplayer calls (docs-editor's collab series; absent for read-only static views). */
export interface CollabApi {
  jumpTo?(client: number): boolean;
  follow?(client: number | null): void;
  setCommenting?(on: boolean): void;
}

const SHOWN = 8;
/** A mouse click jumps once no second click follows: a jump scrolls the header away from under that second click. */
const DOUBLE_MS = 300;

/** Face clicks: a key or a lone click jumps; a double-click follows (its first click's jump never runs). */
function useFaceClicks(acts: Acts | null) {
  const later = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(later.current), []);
  return {
    click: (p: Present) => (e: MouseEvent) => {
      clearTimeout(later.current);
      if (e.detail === 0) return acts?.jump(p);
      if (e.detail === 1) later.current = setTimeout(() => acts?.jump(p), DOUBLE_MS);
    },
    double: (p: Present) => () => (clearTimeout(later.current), acts?.follow(p)),
  };
}

/** "Ada Lovelace", "Scribe (agent)", "Scribe (agent) for Ada Lovelace". */
export const whoOf = (p: Present) => (p.solo ? `${p.name} (agent)` : p.agent ? `${p.agent} (agent) for ${p.name}` : p.name);
const said = (p: Present) => `${whoOf(p)} · ${p.mode}`;

/** A person's face; an agent alone is the agent mark; an agent for a person is that person's face with the mark on it. */
function Face({ p }: { p: Present }) {
  return (
    <>
      {p.solo ? <WriterMark person={null} agent={{ name: p.name }} size={20} /> : <Avatar person={{ name: p.name, email: p.email, avatar_url: p.avatar }} size={20} />}
      {p.agent && !p.solo && (
        <span className="dx-here-agent" aria-hidden>
          <Bot size={9} strokeWidth={2.5} />
        </span>
      )}
      <span className="dx-here-dot" style={{ background: p.color }} aria-hidden />
    </>
  );
}

interface RowProps {
  others: Present[];
  api: CollabApi | null;
  following: number | null;
  onFollow(client: number | null): void;
}

export function PresenceRow({ others, api, following, onFollow }: RowProps) {
  const [listAt, setListAt] = useState<HTMLElement | null>(null);
  const acts = actions(api, following, onFollow);
  const face = useFaceClicks(acts);
  if (!others.length) return null;
  // A jump or a Follow from the list closes it: an Esc to close it would stop the follow just started.
  const close = <T,>(fn: (p: T) => void) => (p: T) => (setListAt(null), fn(p));
  const inList = acts && { ...acts, jump: close(acts.jump), follow: close(acts.follow) };
  const more = others.length - SHOWN;
  const list = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
    e.preventDefault();
    setListAt(e.currentTarget);
  };
  return (
    <span className="dx-meta-item dx-here" role="group" aria-label={`Here now: ${others.map(whoOf).join(", ")}`}>
      {others.slice(0, SHOWN).map((p) =>
        acts ? (
          <button key={p.key} type="button" className="dx-here-face" title={said(p)} aria-label={said(p)} aria-current={following === p.client || undefined}
            onClick={face.click(p)} onDoubleClick={face.double(p)} onKeyDown={list}>
            <Face p={p} />
          </button>
        ) : (
          <span key={p.key} className="dx-here-face" title={said(p)}>
            <Face p={p} />
          </span>
        ),
      )}
      {more > 0 && (
        <button type="button" className="dx-here-more" aria-haspopup="dialog" aria-expanded={!!listAt} onClick={(e) => setListAt(listAt ? null : e.currentTarget)}>
          +{more}
        </button>
      )}
      {listAt && (
        <Popover anchor={listAt} placement="below" label="Here now" width={300} onClose={() => setListAt(null)} className="dx-here-pop">
          <PeopleList others={others} acts={inList} following={following} />
        </Popover>
      )}
    </span>
  );
}

type Acts = { jump(p: Present): void; follow(p: Present): void; stop(): void };

function Who({ p }: { p: Present }) {
  return (
    <>
      <span className="dx-here-face"><Face p={p} /></span>
      <span className="dx-here-name">{whoOf(p)}</span>
      <span className="dx-here-mode">{p.mode}</span>
    </>
  );
}

/** Jump and follow, the editor's or a reader's (over the carets it draws); none before the body is ready. */
function actions(api: CollabApi | null, following: number | null, onFollow: RowProps["onFollow"]): Acts | null {
  if (!api?.jumpTo || !api.follow) return null;
  const stop = () => (api.follow!(null), onFollow(null));
  return {
    jump: (p) => void api.jumpTo!(p.client),
    follow: (p) => (following === p.client ? stop() : (api.follow!(p.client), onFollow(p.client))),
    stop,
  };
}

function PeopleList({ others, acts, following }: { others: Present[]; acts: Acts | null; following: number | null }) {
  return (
    <ul className="dx-here-list">
      {others.map((p, i) => (
        <li key={p.key}>
          {acts ? (
            <button type="button" className="dx-here-who" onClick={() => acts.jump(p)} {...(i === 0 ? { "data-autofocus": "" } : {})}>
              <Who p={p} />
            </button>
          ) : (
            // A static reader can't jump: the row is text, and focus stays on the list itself (Escape closes it).
            <span className="dx-here-who">
              <Who p={p} />
            </span>
          )}
          {acts && (
            <button type="button" className="btn ghost dx-here-follow" aria-pressed={following === p.client} aria-label={`Follow ${whoOf(p)}`} onClick={() => acts.follow(p)}>
              Follow
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
