// Where the Docs column says you are (the front tab's view), which doc space it shows, and how its rows open views.

import { useRef } from "react";
import type { PageRef, Session } from "../../host/omega";
import type { Actions } from "../../host/omega";
import { frontTab } from "../../host/shell";
import { paths } from "../../data/client";
import { cache, docs } from "../../data/store";
import type { DocSpace, ListOut, Me } from "../../data/types";
import { goDocs, rememberDocsSpace, spaceOfRef } from "../nav";
import { isYours, listable, personalKeyOf } from "../personal";

/** The front tab's Docs view: its kind, space key and page id. */
export interface Here {
  kind: string | null;
  ds: string | null;
  pg: string | null;
}

export function hereOf(session: Session): Here {
  const p = frontTab(session)?.page;
  return { kind: p?.kind ?? null, ds: spaceOfRef(p), pg: p?.params?.pg ?? null };
}

/** A row is lit when it is the view in front: same kind, same page, and the same space when both name one. */
export function isLit(here: Here, ref: PageRef): boolean {
  if (here.kind !== ref.kind) return false;
  const pg = ref.params?.pg;
  if (pg) return here.pg === pg;
  const ds = ref.params?.ds;
  return !ds || !here.ds || here.ds === ds;
}

/** Spaces in the switcher's order: your personal space (`mine`, see personalKeyOf), starred, then team (and archive)
 * spaces; by name within. Another person's personal space is never listed (an older server's list had them). */
export function sortSpaces(list: DocSpace[], mine?: string | null): DocSpace[] {
  const rank = (s: DocSpace) => (isYours(s, mine) ? 0 : s.starred ? 1 : 2);
  // oxlint-disable-next-line unicorn/no-array-sort -- sorts an array this code owns, as in the Folio source
  return listable(list, mine).sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

/** The space the column shows: the front view's, else your personal space (before /me, the list's), else your
 * default, else the last one used, else the first. */
export function pickSpace(front: string | null, last: string | null, me: Me | undefined, list: ListOut<DocSpace> | undefined): string | null {
  if (front) return front;
  const mine = personalKeyOf(me);
  const yours = mine === undefined ? list?.items.find((s) => isYours(s, undefined))?.key : mine;
  if (yours) return yours;
  const known = (k: string | null | undefined): k is string => !!k && (!list || list.items.some((s) => s.key === k));
  if (known(me?.default_space_key)) return me.default_space_key;
  if (known(last)) return last;
  return sortSpaces(list?.items ?? [], mine)[0]?.key ?? null;
}

export type Open = (ref: PageRef) => void;

/** One stable open function for every row (rows are memoised): it reads the latest session through a ref. */
export function useOpen(session: Session, actions: Actions): Open {
  const live = useRef({ session, actions });
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  live.current = { session, actions };
  const open = useRef<Open | null>(null);
  open.current ??= (ref) => {
    const ds = spaceOfRef(ref);
    if (ds) rememberDocsSpace(ds);
    void goDocs(live.current.session, live.current.actions.call, ref);
  };
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  return open.current;
}

/** Warm a space's tree (hovering it in the switcher). */
export function prefetchTree(key: string) {
  const k = paths.tree(key);
  if (cache.due(k, 60_000)) void cache.fetch(k, () => docs().tree(key), { persist: true }).catch(() => {});
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
