import { describe, expect, it } from "vitest";

import { buildOrgTree } from "./org-chart";
import type { Person } from "./types";

const person = (id: string, name: string, manager_id?: string): Person => ({
  id,
  name,
  email: `${id}@example.test`,
  manager_id,
});

describe("buildOrgTree", () => {
  it("groups reports beneath their manager and keeps missing managers at the root", () => {
    const tree = buildOrgTree([
      person("p-1", "Mira"),
      person("p-2", "Ari", "p-1"),
      person("p-3", "Uma", "missing"),
      person("p-4", "Lee", "p-1"),
    ]);

    expect(tree.map((node) => [node.person.name, node.reports.map((report) => report.person.name)])).toEqual([
      ["Mira", ["Ari", "Lee"]],
      ["Uma", []],
    ]);
  });

  it("retains people in a cyclic reporting chain without recursing forever", () => {
    const tree = buildOrgTree([person("p-1", "Ari", "p-2"), person("p-2", "Lee", "p-1")]);

    expect(tree).toHaveLength(1);
    expect(tree[0]?.reports[0]?.person.name).toBe("Lee");
  });
});
