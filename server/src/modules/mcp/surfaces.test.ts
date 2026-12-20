// What a connected agent sees of the modules added since v0.2.5. Every operation of Drive, Expenses, CRM, the NDA
// part of Sign and a config API (`x.<slug>`) is an MCP tool (`.` as `_`) and an `omzero` command (`.` as words).
// Both are made from the module's OpenAPI with no code of their own.

import { describe, expect, test } from "bun:test";

import { find, normalize } from "../../cli/dynamic.ts";
import { spec as auditSpec } from "../audit/index.ts";
import { spec as crmSpec } from "../crm/index.ts";
import { spec as driveSpec } from "../drive/index.ts";
import { spec as expensesSpec } from "../expenses/index.ts";
import { spec as identitySpec } from "../identity/index.ts";
import { document } from "../platform/apis/openapi.ts";
import { parseApiSpec } from "../platform/apis/spec.ts";
import { spec as signSpec } from "../sign/index.ts";
import { type Operation, operations } from "./ops.ts";

/** MCP tool names: at most 64 of these characters. */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

const SURFACES: Record<string, { ops: () => Operation[]; ids: readonly string[] }> = {
  drive: {
    ops: () => operations(driveSpec().openapi()),
    ids: [
      "drive.drives_list",
      "drive.drives_create",
      "drive.drives_delete",
      "drive.items_list",
      "drive.items_get",
      "drive.folders_create",
      "drive.items_update",
      "drive.items_delete",
      "drive.files_upload",
      "drive.files_text",
      "drive.files_link",
      "drive.uploads_create",
      "drive.uploads_put",
      "drive.shares_create",
      "drive.links_create",
      "drive.trash_list",
      "drive.trash_restore",
      "drive.search",
      "drive.comments_create",
      "drive.admin_status",
    ],
  },
  expenses: {
    ops: () => operations(expensesSpec().openapi()),
    ids: [
      "expenses.list",
      "expenses.create",
      "expenses.get",
      "expenses.update",
      "expenses.delete",
      "expenses.receipts.add",
      "expenses.reimburse",
      "expenses.policy.get",
      "expenses.export",
      "expenses.import",
    ],
  },
  crm: {
    ops: () => operations(crmSpec().openapi()),
    ids: [
      "crm.status",
      "crm.admin_install",
      "crm.admin_remove",
      "crm.admin_purge",
      "crm.companies.list",
      "crm.companies.create",
      "crm.companies.get",
      "crm.companies.update",
      "crm.companies.delete",
      "crm.people.list",
      "crm.people.create",
      "crm.people.get",
      "crm.people.update",
      "crm.people.delete",
      "crm.deals.list",
      "crm.deals.create",
      "crm.deals.get",
      "crm.deals.update",
      "crm.deals.delete",
      "crm.notes.list",
      "crm.notes.create",
      "crm.notes.get",
      "crm.notes.update",
      "crm.notes.delete",
    ],
  },
  audit: {
    ops: () => operations(auditSpec().openapi()),
    ids: ["audit.list"],
  },
  nda: {
    ops: () => operations(signSpec().openapi()),
    ids: [
      "sign.nda_list",
      "sign.nda_create",
      "sign.nda_get",
      "sign.nda_update",
      "sign.nda_delete",
      "sign.nda_preview",
      "sign.nda_send",
      "sign.nda_settings_get",
      "sign.nda_settings_set",
      "sign.nda_sent_get",
    ],
  },
  // The Google-only sign-in lock's settings.
  lock: {
    ops: () => operations(identitySpec().openapi()),
    ids: ["access.google_lock_get", "access.google_lock_set", "access.google_lock_test"],
  },
  config: {
    ops: () =>
      operations(
        document([["parts", parseApiSpec({ title: "Parts", fields: { name: { type: "string", required: true } } })]]),
      ),
    ids: ["x.parts.list", "x.parts.create", "x.parts.get", "x.parts.update", "x.parts.delete"],
  },
};

describe.each(Object.entries(SURFACES))("%s", (_name, surface) => {
  const ops = surface.ops();

  test("each operation is a tool with a valid, unique name", () => {
    const names = ops.map((op) => op.toolName());
    for (const name of names) expect(name).toMatch(TOOL_NAME);
    expect(new Set(names).size).toBe(names.length);
    for (const id of surface.ids) expect(names).toContain(id.replaceAll(".", "_"));
  });

  test("each operation is an omzero command", () => {
    const commands = ops.map((op) => normalize(op.id));
    expect(new Set(commands).size).toBe(commands.length);
    for (const id of surface.ids) {
      // `omzero drive items list`: the id's words, with `_` and `.` as spaces.
      const words = id.split(/[._]/);
      const found = find(ops, words);
      expect(found?.[0].id, words.join(" ")).toBe(id);
      expect(found?.[1]).toBe(words.length);
    }
  });
});
