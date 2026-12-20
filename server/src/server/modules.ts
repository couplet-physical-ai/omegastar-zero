import type { ModuleSpec } from "../core/index.ts";

// The order is that of v0.2.5
import { spec as setupSpec } from "../modules/setup/index.ts";
import { spec as identitySpec } from "../modules/identity/index.ts";
import { spec as platformSpec } from "../modules/platform/index.ts";
import { spec as peopleSpec } from "../modules/people/index.ts";
import { spec as connectionsSpec } from "../modules/connections/index.ts";
import { spec as vaultSpec } from "../modules/vault/index.ts";
import { spec as chatSpec } from "../modules/chat/index.ts";
import { spec as docsSpec } from "../modules/docs/index.ts";
import { spec as erpSpec } from "../modules/erp/index.ts";
import { spec as signSpec } from "../modules/sign/index.ts";
import { spec as driveSpec } from "../modules/drive/index.ts";
import { spec as meetSpec } from "../modules/meet/index.ts";
import { spec as tasksSpec } from "../modules/tasks/index.ts";
import { spec as notifySpec } from "../modules/notify/index.ts";
import { spec as mentionsSpec } from "../modules/mentions/index.ts";
import { spec as mcpSpec } from "../modules/mcp/index.ts";
import { spec as servicesSpec } from "../modules/services/index.ts";
import { spec as proxmoxSpec } from "../modules/proxmox/index.ts";
import { spec as uiSpec } from "../modules/ui/index.ts";
import { spec as expensesSpec } from "../modules/expenses/index.ts";
import { spec as auditSpec } from "../modules/audit/index.ts";
import { spec as crmSpec } from "../modules/crm/index.ts";

/// Every built-in module, in the order the app lists them. Add a module with one line here.
export function all(): ModuleSpec[] {
  return [
    setupSpec(),
    identitySpec(),
    platformSpec(),
    peopleSpec(),
    connectionsSpec(),
    vaultSpec(),
    chatSpec(),
    docsSpec(),
    erpSpec(),
    signSpec(),
    driveSpec(),
    meetSpec(),
    tasksSpec(),
    notifySpec(),
    mentionsSpec(),
    mcpSpec(),
    servicesSpec(),
    proxmoxSpec(),
    uiSpec(),
    expensesSpec(),
    crmSpec(),
    auditSpec(),
  ];
}
