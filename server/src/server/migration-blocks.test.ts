import { describe, expect, test } from "bun:test";

import { MIGRATOR } from "../core/migrations/index.ts";
import { all } from "./modules.ts";

/// Each module's migrations sit in blocks of 1000 versions of its own (AGENTS.md "Database").
/// Two modules in one block would share versions in the one tracking table.
describe("migration blocks", () => {
  test("core keeps 1000 to 1999, and no two modules share a block of 1000 versions", () => {
    expect(MIGRATOR.migrations.every((migration) => migration.version >= 1000 && migration.version <= 1999)).toBe(true);
    const owner = new Map<number, string>();
    for (const migration of MIGRATOR.migrations) owner.set(Math.floor(migration.version / 1000), "core");
    const shared: string[] = [];
    for (const spec of all()) {
      for (const migration of spec.migrations?.migrations ?? []) {
        const block = Math.floor(migration.version / 1000);
        const held = owner.get(block);
        if (held !== undefined && held !== spec.id) shared.push(`${migration.version}: ${spec.id} and ${held}`);
        owner.set(block, spec.id);
      }
    }
    expect(shared).toEqual([]);
  });
});
