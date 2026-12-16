/**
 * Sign-in accounts for the shared people search. Group members are Keycloak users, and some have no
 * directory profile (as the first admin), so Access searches `GET /api/v1/access/users`, not the directory.
 */
import { api } from "../../api/client";
import { photoPath, rankPeople } from "../../ui";
import { PEOPLE_LIMIT, type PersonRef } from "../../ui/peopleSearch";
import type { AccessUser } from "./state";

/** How many accounts Keycloak is asked for, so ranking has more than the shown rows to choose from. */
const CANDIDATES = 25;

/** An account as the people search shows it; directory people share its id, so their photo shows. */
export function accountRef(user: AccessUser): PersonRef {
  return { id: user.id, name: user.name || user.email, email: user.email, photo_url: photoPath(user.id), title: user.enabled ? null : "Disabled" };
}

/** Accounts matching `query`, best first. Keycloak matches one text in the email, name or username,
 *  so it gets the longest word; ranking then checks every word. */
export async function searchAccessUsers(query: string): Promise<PersonRef[]> {
  const longest = query.trim().split(/\s+/).toSorted((a, b) => b.length - a.length)[0];
  if (!longest) return [];
  const page = await api.get<{ items: AccessUser[] }>("/api/v1/access/users", { search: longest, max: CANDIDATES });
  return rankPeople(query, page.items.map(accountRef)).slice(0, PEOPLE_LIMIT);
}
