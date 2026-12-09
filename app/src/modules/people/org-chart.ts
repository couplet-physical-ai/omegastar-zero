import type { OrgNode, Person } from "./types";

export function peopleFromOrgChart(nodes: readonly OrgNode[]): Person[] {
  const people: Person[] = [];
  const seen = new Set<string>();
  const visit = (node: OrgNode) => {
    if (seen.has(node.person.id)) return;
    seen.add(node.person.id);
    people.push(node.person);
    for (const report of node.reports) visit(report);
  };
  for (const node of nodes) visit(node);
  return people;
}

export function buildOrgTree(people: readonly Person[]): OrgNode[] {
  const byId = new Map<string, Person>();
  const children = new Map<string, string[]>();
  const roots: string[] = [];
  for (const person of people) {
    byId.set(person.id, person);
    children.set(person.id, []);
  }
  for (const person of people) {
    const managerId = person.manager_id;
    if (!managerId || managerId === person.id || !byId.has(managerId)) {
      roots.push(person.id);
      continue;
    }
    children.get(managerId)?.push(person.id);
  }

  const visited = new Set<string>();
  const makeNode = (id: string, ancestors: ReadonlySet<string>): OrgNode | undefined => {
    const person = byId.get(id);
    if (!person || visited.has(id) || ancestors.has(id)) return undefined;
    visited.add(id);
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(id);
    const reports = (children.get(id) ?? [])
      .map((childId) => makeNode(childId, nextAncestors))
      .filter((node): node is OrgNode => node !== undefined)
      .toSorted((left, right) => left.person.name.localeCompare(right.person.name));
    return { person, reports };
  };

  const tree = roots
    .map((id) => makeNode(id, new Set<string>()))
    .filter((node): node is OrgNode => node !== undefined);
  for (const person of people) {
    if (!visited.has(person.id)) {
      const node = makeNode(person.id, new Set<string>());
      if (node) tree.push(node);
    }
  }
  return tree.toSorted((left, right) => left.person.name.localeCompare(right.person.name));
}
