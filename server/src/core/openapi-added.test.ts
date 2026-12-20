import { describe, expect, test } from "bun:test";

import type { ModuleSpec } from "./module.ts";
import { ADDED_REASONS, openApiAdded, readAddedGolden, regenerated, servedStatic } from "./openapi-added.ts";
import { ADDED_SINCE_V025, MODULES_ADDED_SINCE_V025, releaseSpecs } from "./openapi-testing.ts";

// The parity checker accepts exactly what tests/parity/golden/added-0.3.0.json names; it must name what the code adds.
// A module added in a checkout is not part of the release, so these tests leave it out (releaseSpecs).
describe("tests/parity/golden/added-0.3.0.json openapi", () => {
  test("equals ADDED_SINCE_V025 with each addition's place in the served document", async () => {
    const { all } = (await import("../server/modules.ts")) as { all: () => ModuleSpec[] };
    const doc = servedStatic(releaseSpecs(all()));
    const want = openApiAdded(doc);
    // Rewrite with `bun src/core/openapi-added.ts` when ADDED_SINCE_V025 or the code's document changes.
    expect(readAddedGolden().openapi).toEqual(JSON.parse(JSON.stringify(want)) as unknown);
    expect(Object.keys(want.modules)).toEqual(Object.keys(ADDED_SINCE_V025));
    expect(want.modules_added).toEqual([...MODULES_ADDED_SINCE_V025]);
    for (const id of Object.keys(ADDED_SINCE_V025)) expect(ADDED_REASONS[id] ?? "").not.toBe("");
    // Every named path is served, with at least one operation; every named schema and tag exists.
    const schemas = Object.keys((doc.components as { schemas: Record<string, unknown> }).schemas);
    const tags = (doc.tags as { name: string }[]).map((tag) => tag.name);
    for (const added of Object.values(want.modules)) {
      for (const path of added.paths ?? []) expect(Object.keys(path.operations).length).toBeGreaterThan(0);
      for (const name of added.schemas ?? []) expect(schemas).toContain(name);
      for (const tag of added.tags ?? []) expect(tags).toContain(tag.name);
      for (const parameter of added.parameters ?? []) expect(parameter.in).not.toBe("");
    }
  });

  test("the named operations are the ones the 0.3.0 modules and features add", async () => {
    const { all } = (await import("../server/modules.ts")) as { all: () => ModuleSpec[] };
    const doc = servedStatic(releaseSpecs(all()));
    const want = openApiAdded(doc);
    const named = (id: string) => (want.modules[id]?.paths ?? []).flatMap((path) => Object.values(path.operations));
    const served = Object.values(doc.paths as Record<string, Record<string, { operationId?: string }>>).flatMap((item) =>
      Object.values(item).flatMap((op) => (typeof op?.operationId === "string" ? [op.operationId] : [])),
    );
    for (const id of Object.keys(want.modules)) {
      // Each named operation is served, once, and belongs to its module.
      for (const op of named(id)) expect([op, served.filter((s) => s === op).length, op.startsWith(`${id}.`)]).toEqual([op, 1, true]);
    }
    // A module new since v0.2.5 is named whole: every operation it serves.
    for (const id of MODULES_ADDED_SINCE_V025) {
      expect(named(id).toSorted()).toEqual(served.filter((op) => op.startsWith(`${id}.`)).toSorted());
    }
  });

  test("its MCP tools and CLI commands are the ones the named operations generate, in served order", async () => {
    const { all } = (await import("../server/modules.ts")) as { all: () => ModuleSpec[] };
    // Rewrite with `bun src/core/openapi-added.ts` after naming an operation in ADDED_SINCE_V025.
    expect(await regenerated(releaseSpecs(all()))).toEqual(readAddedGolden());
  });

  test("its permissions name per place exactly what the new modules add: admin all, member the documented defaults", () => {
    const perms = readAddedGolden().permissions as { catalog: { id: string }[]; builtin_roles: Record<string, string[]> };
    const levels = ["drive", "expenses", "crm", "audit"].flatMap((m) => ["read", "write", "admin"].map((l) => `${m}:${l}`));
    expect(perms.catalog.map((p) => p.id).toSorted()).toEqual([...levels, "drive:share_public"].toSorted());
    expect(perms.builtin_roles.admin).toEqual([...levels, "drive:share_public"].toSorted());
    // docs: members get Drive (read, write, public links), Expenses and CRM (read, write).
    expect(perms.builtin_roles.member).toEqual(["crm:read", "crm:write", "drive:read", "drive:share_public", "drive:write", "expenses:read", "expenses:write"]);
    expect(perms.builtin_roles.guest).toEqual([]);
  });

  test("its settings rows are the keys the code writes, and config APIs have a permission template", async () => {
    const file = readAddedGolden() as { settings: { rows: { key: string; source: string }[] }; permissions: { config_api: { catalog: { id: string }[] } } };
    expect(file.settings.rows.length).toBe(18);
    for (const row of file.settings.rows) expect(await Bun.file(new URL(`../../../${row.source}`, import.meta.url)).text()).toContain(`"${row.key}"`);
    expect(file.permissions.config_api.catalog.map((p) => p.id)).toEqual(["x.<slug>:read", "x.<slug>:write", "x.<slug>:admin"]);
  });


  test("its stored marks are the ones identity writes on keys made on 0.3.0", async () => {
    const file = readAddedGolden() as { stored: { items: { id: string; match: { array_elements_added: string[] } }[] } };
    const store = await Bun.file(new URL("../modules/identity/store.ts", import.meta.url)).text();
    const marks = file.stored.items.find((i) => i.id === "api-key-marks")?.match.array_elements_added ?? [];
    expect(marks).toEqual(["~grants", "~owner"]);
    for (const mark of marks) expect(store).toContain(`"${mark}"`);
  });
});
