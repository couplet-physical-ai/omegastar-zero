//! tests/parity/golden/added-0.3.0-dormant-crm.json holds the release's record of its additions for one server.
//! That server kept a v0.2.5 service module under the id `crm`.
//!
//! The built-in CRM stays dormant there (NEW_BUILT_INS). It serves nothing and adds no module row or permission.
//! The additions that followed it follow what precedes them.
//!
//! The same generator as added-0.3.0.json (`regenerated`) writes it from the modules that server serves.
//! added-0.3.0.json names its frame insertions by hand.
//! Here they come from the code: the module list and the admin's permissions of a server
//! whose `crm` is the old module below.
//!
//! Rewrite with `bun src/modules/services/dormant-golden.ts` after added-0.3.0.json or the module order changes.

import { writeFileSync } from "node:fs";

import type { ModuleSpec } from "../../core/module.ts";
import { regenerated } from "../../core/openapi-added.ts";
import { releaseSpecs } from "../../core/openapi-testing.ts";
import { testState } from "../../core/testing.ts";
import { access as driveAccess } from "../drive/sso.ts";
import { access as erpAccess } from "../erp/index.ts";
import { catalog, permissions } from "../identity/auth.ts";
import { announce, announced, type ModuleAccess, withdraw } from "../identity/modules.ts";

export const DORMANT_CRM_GOLDEN = new URL("../../../../tests/parity/golden/added-0.3.0-dormant-crm.json", import.meta.url);

/// A v0.2.5 service module under `crm`, as the live upgrade check installs it.
/// It has the three levels and one permission of its own.
export const LEGACY_CRM: ModuleAccess = {
  id: "crm",
  permissions: { "crm:legacy": "Use the legacy CRM notes" },
  defaults: {},
};

interface Insert {
  array: string;
  key?: string | null;
  frames: { tool: string }[];
  items: { after: string; value: unknown }[];
}

/// The module ids and the admin's permissions, in served order, of a release server whose `crm` is [`LEGACY_CRM`].
/// Drive and the ERP announce their own permissions at start, as the server does.
function dormantServer(specs: readonly ModuleSpec[]): { modules: string[]; whoami: string[] } {
  const state = testState(releaseSpecs(specs));
  state.setDormant(["crm"]);
  const before = new Set(announced().map((one) => one.id));
  for (const access of [erpAccess(), driveAccess(), LEGACY_CRM]) announce(access);
  try {
    return { modules: state.modules().map((one) => one.spec.id), whoami: permissions(["admin"], catalog(state)) };
  } finally {
    for (const one of announced()) if (!before.has(one.id)) withdraw(one.id);
  }
}

/// The golden of that server: `regenerated` from the modules it serves, with the module-list and whoami insertions
/// as they fall there.
export async function dormantCrmGolden(): Promise<Record<string, unknown>> {
  const { all } = (await import("../../server/modules.ts")) as { all: () => ModuleSpec[] };
  const base = await regenerated(releaseSpecs(all()).filter((spec) => spec.id !== "crm"));
  const { modules, whoami } = dormantServer(all());
  const frames = base.mcp_frames as { insert: Insert[] } & Record<string, unknown>;
  const insert = frames.insert.map((entry): Insert => {
    if (entry.array === "items" && entry.key === "id") {
      const items = entry.items
        .filter((item) => modules.includes((item.value as { id: string }).id))
        .map((item) => {
          const at = modules.indexOf((item.value as { id: string }).id);
          return { after: modules[at - 1] ?? "", value: item.value };
        });
      return { ...entry, items };
    }
    if (entry.array === "permissions" && entry.frames.some((frame) => frame.tool === "whoami")) {
      // The old module's crm:* were in v0.2.5's answer already; the release adds none of them here.
      const items = entry.items
        .map((item) => String(item.value))
        .filter((value) => !value.startsWith("crm:") && whoami.includes(value))
        .map((value) => ({ after: whoami[whoami.indexOf(value) - 1] ?? "", value }));
      return { ...entry, items };
    }
    return entry;
  });
  return { ...base, mcp_frames: { ...frames, insert } };
}

if (import.meta.main) {
  writeFileSync(DORMANT_CRM_GOLDEN, `${JSON.stringify(await dormantCrmGolden(), null, 2)}\n`);
}
