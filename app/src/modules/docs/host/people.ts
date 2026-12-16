// The editor's people (`@` suggestions, mention chips, recent people) come from the app's one people source
// (ui/peopleSearch.ts: the People directory, ranked as every picker ranks it). The page's DocServices hand these to
// the editor; the editor itself never imports app code.

import { api } from "../../../api/client";
import { lookupPerson, recentPeople, rememberPerson, searchPeople, type PersonRef } from "../../../ui/peopleSearch";
import type { PersonHit } from "../editor/types";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A picker's person as the editor takes it. The photo is an API path: a browser loads it with the session cookie;
 *  the Tauri app has no cookie, so there the editor shows initials. */
export function personHit(p: PersonRef): PersonHit {
  return { id: p.id.toLowerCase(), email: p.email, name: p.name, avatar: api.needsBlobUrl() ? undefined : api.url(p.photo_url) };
}

/** `DocServices.searchPeople`: a query that is exactly a person id (how the editor asks who a mention names) looks
 *  that person up; anything else searches the directory. */
export async function searchPeopleHits(q: string): Promise<PersonHit[]> {
  const id = q.trim();
  if (UUID_RE.test(id)) {
    const p = await lookupPerson(id.toLowerCase());
    return p ? [personHit(p)] : [];
  }
  return (await searchPeople(q)).map(personHit);
}

/** `DocServices.recentPeople`: the people picked lately in any picker on this device, newest first. */
export const recentPeopleHits = (): PersonHit[] => recentPeople().map(personHit);

/** `DocServices.rememberPerson`: a mention picked in the editor joins the recent people every picker offers. */
export function rememberPersonHit(p: PersonHit) {
  if (UUID_RE.test(p.id)) rememberPerson({ id: p.id, name: p.name, email: p.email, photo_url: "" });
}
