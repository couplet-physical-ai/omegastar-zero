//! The org chart: roots are people without a manager in the list, sorted by id;
//! reports sorted by id; people caught in a manager cycle follow as extra roots, sorted by id.

import type { OrgNode, Person } from "./model.ts";

/// `Uuid`'s order (bytes) is the order of its lower-case hyphenated text.
function byId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildOrgChart(people: Person[]): OrgNode[] {
  const byIdMap = new Map<string, Person>();
  for (const person of people) byIdMap.set(person.id, person);
  const children = new Map<string, string[]>();
  const roots: string[] = [];
  for (const person of byIdMap.values()) {
    if (person.manager_id === null || !byIdMap.has(person.manager_id)) roots.push(person.id);
  }
  roots.sort(byId);
  for (const person of byIdMap.values()) {
    const managerId = person.manager_id;
    if (managerId !== null && byIdMap.has(managerId)) {
      const reports = children.get(managerId);
      if (reports === undefined) children.set(managerId, [person.id]);
      else reports.push(person.id);
    }
  }
  for (const reports of children.values()) reports.sort(byId);
  const chart: OrgNode[] = [];
  for (const id of roots) {
    const node = buildNode(id, byIdMap, children);
    if (node !== undefined) chart.push(node);
  }
  const cycleRoots = [...byIdMap.keys()].toSorted(byId);
  for (const id of cycleRoots) {
    const node = buildNode(id, byIdMap, children);
    if (node !== undefined) chart.push(node);
  }
  return chart;
}

function buildNode(id: string, people: Map<string, Person>, children: Map<string, string[]>): OrgNode | undefined {
  const person = people.get(id);
  if (person === undefined) return undefined;
  people.delete(id);
  const childIds = children.get(id) ?? [];
  children.delete(id);
  const reports: OrgNode[] = [];
  for (const child of childIds) {
    const node = buildNode(child, people, children);
    if (node !== undefined) reports.push(node);
  }
  return { person, reports };
}
