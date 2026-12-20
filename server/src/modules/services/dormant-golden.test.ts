// The generator writes tests/parity/golden/added-0.3.0-dormant-crm.json for a server whose `crm` is a v0.2.5 module.
// It holds the release's additions without the dormant built-in CRM, each at its place on that server.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { DORMANT_CRM_GOLDEN, dormantCrmGolden } from "./dormant-golden.ts";

const named = (value: unknown): string => (typeof value === "string" ? value : (value as { id: string }).id);

describe("tests/parity/golden/added-0.3.0-dormant-crm.json", () => {
  test("equals the generator's output", async () => {
    // Rewrite with `bun src/modules/services/dormant-golden.ts` after added-0.3.0.json or the module order changes.
    const want = JSON.parse(JSON.stringify(await dormantCrmGolden())) as unknown;
    expect(JSON.parse(readFileSync(DORMANT_CRM_GOLDEN, "utf8"))).toEqual(want);
  });

  test("names no addition of the built-in CRM, and what followed it follows what precedes it there", async () => {
    const doc = (await dormantCrmGolden()) as {
      openapi: { modules_added: string[]; modules: Record<string, unknown> };
      permissions: { catalog: { id: string }[]; builtin_roles: Record<string, string[]> };
      mcp_frames: { insert: { array: string; items: { after: string; value: unknown }[] }[] };
    };
    expect(doc.openapi.modules_added.toSorted()).toEqual(["audit", "drive", "expenses"]);
    expect(Object.hasOwn(doc.openapi.modules, "crm")).toBe(false);
    const all = [
      ...doc.permissions.catalog.map((one) => one.id),
      ...Object.values(doc.permissions.builtin_roles).flat(),
      ...doc.mcp_frames.insert.flatMap((entry) => entry.items.map((item) => named(item.value))),
    ];
    expect(all.filter((id) => id === "crm" || id.startsWith("crm:"))).toEqual([]);
    const pairs = doc.mcp_frames.insert.flatMap((entry) => entry.items.map((item) => [item.after, named(item.value)]));
    expect(pairs).toContainEqual(["expenses", "audit"]);
    expect(pairs).toContainEqual(["expenses:admin", "audit:read"]);
    expect(pairs).toContainEqual(["crm:legacy", "drive:share_public"]);
  });
});
