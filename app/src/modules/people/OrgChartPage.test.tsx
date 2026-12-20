// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";

import { fakeApi, render, settle, unmount } from "../../ui/form/testing";
import { ORG_FLAT_DEPTH, OrgChartPage } from "./OrgChartPage";
import type { OrgNode } from "./types";

const id = (level: number) => `00000000-0000-7000-8000-${String(level).padStart(12, "0")}`;

/** How many lists of reports a list sits in. */
function depthOf(list: Element): number {
  let depth = 0;
  for (let at = list.parentElement?.closest(".people-org-children"); at; at = at.parentElement?.closest(".people-org-children")) depth += 1;
  return depth;
}

/** One reporting line `length` people long, the first at the top. */
function chain(length: number): OrgNode[] {
  let node: OrgNode | null = null;
  for (let level = length; level >= 1; level -= 1) {
    const person = { id: id(level), name: `Level ${level} Example`, email: `level${level}@example.com`, title: "Engineer", manager_id: level > 1 ? id(level - 1) : null, active: true };
    node = { person, reports: node ? [node] : [] };
  }
  return node ? [node] : [];
}

afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("the org chart", () => {
  it("stops indenting from the flat depth on: deeper reports line up and name their level", async () => {
    fakeApi(({ method, path }) => (method === "GET" && path === "/api/v1/people/org-chart" ? { status: 200, body: { items: chain(15) } } : undefined));
    const host = await render(<OrgChartPage />);
    await settle();

    const lists = [...host.querySelectorAll<HTMLUListElement>(".people-org-children")];
    // 15 people: 14 lists of reports, the ones under a person at the flat depth or deeper are flat
    expect(lists).toHaveLength(14);
    for (const list of lists) expect(list.hasAttribute("data-flat")).toBe(depthOf(list) >= ORG_FLAT_DEPTH);
    expect(lists.filter((list) => list.hasAttribute("data-flat"))).toHaveLength(14 - ORG_FLAT_DEPTH);

    const levels = [...host.querySelectorAll(".people-org-level")].map((level) => level.textContent);
    expect(levels[0]).toBe(`Level ${ORG_FLAT_DEPTH + 1} · `);
    expect(levels.at(-1)).toBe("Level 15 · ");
    expect(levels).toHaveLength(15 - ORG_FLAT_DEPTH);
  });

  it("shows no level on a chart that never gets that deep", async () => {
    fakeApi(({ method, path }) => (method === "GET" && path === "/api/v1/people/org-chart" ? { status: 200, body: { items: chain(ORG_FLAT_DEPTH) } } : undefined));
    const host = await render(<OrgChartPage />);
    await settle();
    expect(host.querySelectorAll(".people-org-branch")).toHaveLength(ORG_FLAT_DEPTH);
    expect(host.querySelectorAll(".people-org-children")).toHaveLength(ORG_FLAT_DEPTH - 1);
    expect(host.querySelector("[data-flat]")).toBeNull();
    expect(host.querySelector(".people-org-level")).toBeNull();
  });
});
