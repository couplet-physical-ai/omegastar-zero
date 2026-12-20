// Drive's own permissions are in the catalog from the moment Drive starts, before the database or setup, as
// the ERP's are. `whoami` and `/api/me` list drive:share_public at once, where the parity golden names it.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { releaseSpecs } from "../../core/openapi-testing.ts";
import { testState } from "../../core/testing.ts";
import { all } from "../../server/modules.ts";
import { access as erpAccess } from "../erp/index.ts";
import { catalog, permissions } from "../identity/auth.ts";
import { announce, announced, withdraw } from "../identity/modules.ts";
import type { Setup } from "../setup/index.ts";
import { setConnector } from "./context.ts";
import { start } from "./index.ts";
import { SHARE_PUBLIC } from "./model.ts";

const GOLDEN = join(import.meta.dir, "../../../../tests/parity/golden/added-0.3.0.json");

interface Named {
  after: string;
  value: unknown;
}

/** The permissions the golden's whoami frame adds in v0.3.0, each with the permission it follows. */
function goldenPermissions(): Named[] {
  const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as { mcp_frames: { insert: Array<{ array: string; frames: Array<{ tool: string }>; items: Named[] }> } };
  const whoami = golden.mcp_frames.insert.find((entry) => entry.array === "permissions" && entry.frames.some((frame) => frame.tool === "whoami"));
  expect(whoami).toBeDefined();
  return whoami?.items ?? [];
}

describe("drive permissions at start", () => {
  const before = announced().map((module) => module.id);
  afterEach(() => {
    for (const module of announced()) if (!before.includes(module.id)) withdraw(module.id);
    setConnector(null);
  });

  test("drive:share_public is in the catalog and whoami right after start, before setup, where the golden names it", () => {
    // A module added in a checkout would put its own permissions before Drive's; the golden names the release's.
    const state = testState(releaseSpecs(all()));
    expect(state.mode()).toBe("setup");
    expect(() => state.db()).toThrow();
    // What the server starts: the ERP announces erp:approve first thing at boot; then Drive starts.
    announce(erpAccess());
    start(state, null as unknown as Setup);

    const known = catalog(state);
    const whoami = permissions(["admin"], known);
    expect(whoami).toContain(SHARE_PUBLIC);
    const named = goldenPermissions();
    expect(named.find((item) => item.value === SHARE_PUBLIC)?.after).toBe("audit:admin");
    for (const item of named) {
      expect({ value: item.value, after: whoami[whoami.indexOf(item.value as string) - 1] }).toEqual({ value: item.value, after: item.after });
    }
    expect(whoami.indexOf("erp:approve")).toBe(whoami.indexOf(SHARE_PUBLIC) + 1);
    expect(whoami.filter((permission) => permission === SHARE_PUBLIC)).toHaveLength(1);
  });
});
