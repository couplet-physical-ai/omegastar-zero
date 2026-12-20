import { describe, expect, test } from "bun:test";

import "./test-support.ts";

import { pagingLimit } from "./model.ts";
import { groupQueryFilters, groupQueryPaging, owed } from "./parties.ts";
import type { GroupQuery } from "./parties.ts";

describe("parties", () => {
  test("group lists search and filter", () => {
    const query: GroupQuery = { q: "cal", group: " Raw Material ", limit: 5, cursor: null };
    expect(pagingLimit(groupQueryPaging(query))).toBe(5);
    const filters = groupQueryFilters(query, "supplier_name", "supplier_group");
    expect(filters.filters).toEqual([["supplier_group", "=", "Raw Material"]]);
    expect(filters.orFilters.length).toBe(2);
    const none: GroupQuery = { q: null, group: null, limit: null, cursor: null };
    expect(groupQueryFilters(none, "item_name", "item_group").filters).toEqual([]);
  });

  test("parties without bills owe nothing", () => {
    const totals = { Calder: 22680.0 };
    expect(owed(totals, { name: "Calder" })).toBe(22680.0);
    expect(owed(totals, { name: "Mesa" })).toBe(0);
  });
});
