import type { Person, Page } from "./types";

export interface DirectoryFilters {
  search: string;
  team: string;
  department: string;
  manager: string;
  /** Admins' "Show inactive": only people who were deactivated. */
  inactive?: boolean;
}

export type DirectoryQuery = Record<string, string>;

export function queryForDirectory(
  filters: DirectoryFilters,
  cursor?: string | null,
): DirectoryQuery {
  const query: DirectoryQuery = {};
  const values: Array<[keyof DirectoryFilters, string, string]> = [
    ["search", "q", filters.search.trim()],
    ["team", "team_id", filters.team],
    ["department", "department_id", filters.department],
    ["manager", "manager_id", filters.manager],
  ];
  for (const [, parameter, value] of values) {
    if (value) query[parameter] = value;
  }
  if (filters.inactive) query.active = "false";
  if (cursor) query.cursor = cursor;
  return query;
}

export function appendPage(
  current: readonly Person[],
  page: Page<Person>,
): Person[] {
  const positions = new Map(current.map((person, index) => [person.id, index]));
  const combined = [...current];
  for (const person of page.items) {
    const position = positions.get(person.id);
    if (position === undefined) {
      positions.set(person.id, combined.length);
      combined.push(person);
    } else {
      combined[position] = person;
    }
  }
  return combined;
}
