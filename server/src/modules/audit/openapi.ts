/**
 * The OpenAPI document of the Audit module.
 * Its one operation becomes the MCP tool `audit_list` and the command `omzero audit list`.
 * Descriptions are written for agents.
 */

import { z } from "zod";

import { moduleOpenApi, OpenApiRegistry, type OpenApi, u16 } from "../../core/index.ts";
import type { AuditEntry } from "./routes.ts";

const registry = new OpenApiRegistry();

const AuditEntrySchema = registry.register(
  "AuditLogEntry",
  z.object({
    id: z.uuid(),
    at: z.iso.datetime().describe("When the change was made, RFC 3339 in UTC."),
    actor_kind: z.string().describe("Who made it: user, api_key, service or system."),
    actor_id: z.uuid().nullable().describe("The person behind the change; null for the system."),
    action: z.string().describe("What was done, such as people.create. The part before the first dot is the module."),
    target: z.string().describe("What it was done to."),
    data: z.unknown().describe("Details of the change."),
  }) satisfies z.ZodType<AuditEntry>,
);
const AuditPageSchema = registry.register(
  "AuditLogPage",
  z.object({
    items: z.array(AuditEntrySchema),
    next_cursor: z.string().nullable().describe("Pass it as `cursor` for the next page; null on the last one."),
  }),
);

registry.registerPath({
  method: "get",
  path: "/api/v1/audit",
  tags: ["audit"],
  operationId: "audit.list",
  summary: "List audit log entries",
  description:
    "Lists audit log entries, newest first. Admins only (audit:read). Filter by module, actor, action and time. All filters are optional.",
  request: {
    query: z.object({
      module: z.string().nullish().describe("Only actions of this module: the part of the action before the first dot."),
      actor: z.uuid().nullish().describe("Only changes made by this person id."),
      action: z.string().nullish().describe("Only this exact action, such as people.create."),
      from: z.iso.datetime({ offset: true }).nullish().describe("Only entries at or after this RFC 3339 time."),
      to: z.iso.datetime({ offset: true }).nullish().describe("Only entries at or before this RFC 3339 time."),
      limit: u16().nullish().describe("Page size, 1 to 200; 50 by default."),
      cursor: z.string().nullish().describe("The next_cursor of the previous page."),
    }),
  },
  responses: {
    "200": { description: "A page of audit log entries", content: { "application/json": { schema: AuditPageSchema } } },
    "400": { description: "invalid_actor, invalid_time or invalid_cursor on the named field" },
    "403": { description: "forbidden: the caller lacks audit:read" },
  },
});

export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "audit",
    description: "Audit module",
    version: "0.1.0",
    tags: [{ name: "audit", description: "The audit log" }],
  });
}
