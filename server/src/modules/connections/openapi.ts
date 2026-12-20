//! The connections module's OpenAPI fragment (utoipa `ConnectionsApi` of v0.2.5), generated from zod: the request
//! bodies and queries are the `types.ts`/`api.ts` schemas the handlers validate with; the answers, TypeScript
//! interfaces in `types.ts`, get zod schemas for the document only.

import { z } from "zod";

import { i64, moduleOpenApi, type OpenApi, OpenApiRegistry, u16 } from "../../core/index.ts";
import { GrantFilter } from "./api.ts";
import {
  type AccessGrant as AccessGrantT,
  type AccessRequest as AccessRequestT,
  type Approver as ApproverT,
  type ApproverPage as ApproverPageT,
  type CallEntry as CallEntryT,
  type CallPage as CallPageT,
  type ConnectionCatalog as ConnectionCatalogT,
  type ConnectionSummary as ConnectionSummaryT,
  type GrantPage as GrantPageT,
  type MyAccess as MyAccessT,
  type MyAccessPage as MyAccessPageT,
  type RequestPage as RequestPageT,
  accessLevel,
  ApprovalInput,
  ApproverSet,
  authKind,
  ConnectionInput,
  GrantInput,
  ProxyCallInput,
  RequestFilter,
  RequestInput,
  SecretInput,
  targetKind,
} from "./types.ts";

/**
 * The output includes every plain `Option` field. Empty values are `null`.
 * The OpenAPI schema marks those fields as optional.
 */
type Doc<T> = T extends (infer U)[]
  ? Doc<U>[]
  : T extends object
    ? { [K in keyof T as null extends T[K] ? never : K]: Doc<T[K]> } & {
        [K in keyof T as null extends T[K] ? K : never]?: Doc<T[K]>;
      }
    : T;

const registry = new OpenApiRegistry();

// Register the same enum and request schemas that the handlers validate.
const AccessLevel = registry.register("AccessLevel", accessLevel);
const TargetKind = registry.register("TargetKind", targetKind);
const AuthKind = registry.register("AuthKind", authKind);
// `level: Option<AccessLevel>` uses `accessLevel.nullish()`, which the generator writes as `allOf`.
// Utoipa used `oneOf` for the `$ref` and null case, so the document registers a copy with that union.
const ApprovalInputRef = registry.register(
  "ApprovalInput",
  ApprovalInput.extend({ level: z.union([AccessLevel, z.null()]).optional() }),
);
const ApproverSetRef = registry.register("ApproverSet", ApproverSet);
const ConnectionInputRef = registry.register("ConnectionInput", ConnectionInput);
const GrantInputRef = registry.register("GrantInput", GrantInput);
const ProxyCallInputRef = registry.register("ProxyCallInput", ProxyCallInput);
// utoipa listed `RequestFilter` as a component as well as the query of `connections.requests_list`.
registry.register("RequestFilter", RequestFilter);
const RequestInputRef = registry.register("RequestInput", RequestInput);
const SecretInputRef = registry.register("SecretInput", SecretInput);

// Answers.

const AccessGrant = registry.register(
  "AccessGrant",
  z.object({
    id: z.uuid(),
    connection_id: z.uuid(),
    connection_slug: z.string(),
    target_kind: TargetKind,
    target_id: z.uuid(),
    level: AccessLevel,
    created_at: z.iso.datetime(),
    can_revoke: z.boolean(),
    expires_at: z.iso.datetime().nullish(),
    revoked_at: z.iso.datetime().nullish(),
  }) satisfies z.ZodType<Doc<AccessGrantT>>,
);

const AccessRequest = registry.register(
  "AccessRequest",
  z.object({
    id: z.uuid(),
    requester: z.uuid(),
    connection_id: z.uuid(),
    connection_slug: z.string(),
    level: AccessLevel,
    reason: z.string(),
    status: z.string(),
    created_at: z.iso.datetime(),
    can_decide: z.boolean(),
    can_withdraw: z.boolean().describe("The caller made it and it is still pending, so they may withdraw it."),
    decided_at: z.iso.datetime().nullish(),
    decided_by: z.uuid().nullish(),
  }) satisfies z.ZodType<Doc<AccessRequestT>>,
);

const Approver = registry.register(
  "Approver",
  z.object({ target_kind: TargetKind, target_id: z.uuid() }) satisfies z.ZodType<Doc<ApproverT>>,
);

const ApproverPage = registry.register(
  "ApproverPage",
  z
    .object({ items: z.array(Approver), next_cursor: z.string().nullish() })
    .describe(
      "Approvers of a service, in the list shape `{items, next_cursor}`; `next_cursor` is always null.",
    ) satisfies z.ZodType<Doc<ApproverPageT>>,
);

const CallEntry = registry.register(
  "CallEntry",
  z.object({
    actor_id: z.uuid(),
    connection_slug: z.string(),
    method: z.string(),
    path: z.string(),
    status: u16(),
    duration_ms: i64(),
    created_at: z.iso.datetime(),
  }) satisfies z.ZodType<Doc<CallEntryT>>,
);

const CallPage = registry.register(
  "CallPage",
  z
    .object({ items: z.array(CallEntry), next_cursor: z.string().nullish() })
    .describe("Recent proxy calls, newest first; `next_cursor` is always null.") satisfies z.ZodType<Doc<CallPageT>>,
);

const ConnectionSummary = registry.register(
  "ConnectionSummary",
  z.object({
    id: z.uuid(),
    name: z.string(),
    slug: z.string(),
    description: z.string(),
    base_url: z.string(),
    auth_kind: AuthKind,
    secret_set: z.boolean(),
    auth_parameter: z.string().nullish(),
    my_access: z.union([AccessLevel, z.null()]).optional(),
  }) satisfies z.ZodType<Doc<ConnectionSummaryT>>,
);

const ConnectionCatalog = registry.register(
  "ConnectionCatalog",
  z.object({
    items: z.array(ConnectionSummary),
    can_admin: z.boolean(),
    next_cursor: z.string().nullish().describe("The whole catalogue comes in one answer, so this is always null."),
  }) satisfies z.ZodType<Doc<ConnectionCatalogT>>,
);

const GrantPage = registry.register(
  "GrantPage",
  z
    .object({ items: z.array(AccessGrant), next_cursor: z.string().nullish() })
    .describe("Visible access grants, newest first; `next_cursor` is always null.") satisfies z.ZodType<
    Doc<GrantPageT>
  >,
);

const MyAccess = registry.register(
  "MyAccess",
  z.object({
    connection_id: z.uuid(),
    connection_slug: z.string(),
    connection_name: z.string(),
    level: AccessLevel,
    expires_at: z.iso.datetime().nullish(),
  }) satisfies z.ZodType<Doc<MyAccessT>>,
);

const MyAccessPage = registry.register(
  "MyAccessPage",
  z
    .object({ items: z.array(MyAccess), next_cursor: z.string().nullish() })
    .describe("The caller's active access per service; `next_cursor` is always null.") satisfies z.ZodType<
    Doc<MyAccessPageT>
  >,
);

const RequestPage = registry.register(
  "RequestPage",
  z
    .object({ items: z.array(AccessRequest), next_cursor: z.string().nullish() })
    .describe("Visible access requests, newest first; `next_cursor` is always null.") satisfies z.ZodType<
    Doc<RequestPageT>
  >,
);

const SecretResult = registry.register(
  "SecretResult",
  z.object({ secret_set: z.boolean() }) satisfies z.ZodType<{ secret_set: boolean }>,
);

// Operations.

const TAGS = ["connections"];
const slugParams = z.object({ slug: z.string().openapi({ param: { description: "Service slug" } }) });
const requestIdParams = z.object({ id: z.uuid().openapi({ param: { description: "Request id" } }) });

function json(schema: z.ZodType) {
  return { content: { "application/json": { schema } } };
}

function body(schema: z.ZodType) {
  return { ...json(schema), required: true };
}

registry.registerPath({
  method: "get",
  path: "/api/v1/connections",
  tags: TAGS,
  summary: "List the service catalogue and the caller's access",
  operationId: "connections.list",
  responses: { "200": { description: "", ...json(ConnectionCatalog) } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/connections",
  tags: TAGS,
  summary: "Create a service catalogue entry",
  operationId: "connections.create",
  request: { body: body(ConnectionInputRef) },
  responses: { "201": { description: "", ...json(ConnectionSummary) } },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/connections/call-log",
  tags: TAGS,
  summary: "Read recent proxy calls",
  operationId: "connections.call_log",
  responses: { "200": { description: "", ...json(CallPage) } },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/connections/grants",
  tags: TAGS,
  summary: "List grants visible to the caller",
  operationId: "connections.grants_list",
  request: { query: GrantFilter },
  responses: { "200": { description: "", ...json(GrantPage) } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/connections/grants",
  tags: TAGS,
  summary: "Grant access directly to a person or group",
  operationId: "connections.grant_create",
  request: { body: body(GrantInputRef) },
  responses: { "201": { description: "", ...json(AccessGrant) } },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/connections/grants/{id}",
  tags: TAGS,
  summary: "Revoke an access grant",
  operationId: "connections.grant_revoke",
  request: { params: z.object({ id: z.uuid().openapi({ param: { description: "Grant id" } }) }) },
  responses: { "204": { description: "Revoked" } },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/connections/my-access",
  tags: TAGS,
  summary: "List the caller's active service grants",
  operationId: "connections.my_access",
  responses: { "200": { description: "", ...json(MyAccessPage) } },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/connections/requests",
  tags: TAGS,
  summary: "List requests visible to the caller",
  operationId: "connections.requests_list",
  request: { query: RequestFilter },
  responses: { "200": { description: "", ...json(RequestPage) } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/connections/requests",
  tags: TAGS,
  summary: "Request access to a service",
  operationId: "connections.request_access",
  request: { body: body(RequestInputRef) },
  responses: { "201": { description: "", ...json(AccessRequest) } },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/connections/requests/{id}",
  tags: TAGS,
  summary: "Withdraw your own pending access request",
  description:
    "Only the person who asked, and only while the request is pending: a decided request answers 409 request_already_decided. Anyone else gets 404.",
  operationId: "connections.request_withdraw",
  request: { params: requestIdParams },
  responses: { "204": { description: "Withdrawn" } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/connections/requests/{id}/approve",
  tags: TAGS,
  summary: "Approve an access request and create its grant",
  operationId: "connections.request_approve",
  request: { params: requestIdParams, body: body(ApprovalInputRef) },
  responses: { "200": { description: "", ...json(AccessRequest) } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/connections/requests/{id}/deny",
  tags: TAGS,
  summary: "Deny an access request",
  operationId: "connections.request_deny",
  request: { params: requestIdParams },
  responses: { "200": { description: "", ...json(AccessRequest) } },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/connections/{slug}",
  tags: TAGS,
  summary: "Get service metadata without its secret",
  operationId: "connections.get",
  request: { params: slugParams },
  responses: { "200": { description: "", ...json(ConnectionSummary) } },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/connections/{slug}",
  tags: TAGS,
  summary: "Update service metadata",
  operationId: "connections.update",
  request: { params: slugParams, body: body(ConnectionInputRef) },
  responses: { "200": { description: "", ...json(ConnectionSummary) } },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/connections/{slug}",
  tags: TAGS,
  summary: "Delete a service from the catalogue",
  operationId: "connections.delete",
  request: { params: slugParams },
  responses: { "204": { description: "Deleted" } },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/connections/{slug}/approvers",
  tags: TAGS,
  summary: "List people and groups allowed to approve requests",
  operationId: "connections.approvers_list",
  request: { params: slugParams },
  responses: { "200": { description: "", ...json(ApproverPage) } },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/connections/{slug}/approvers",
  tags: TAGS,
  summary: "Replace the approvers for a service",
  operationId: "connections.approvers_set",
  request: { params: slugParams, body: body(ApproverSetRef) },
  responses: { "200": { description: "", ...json(ApproverPage) } },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/connections/{slug}/proxy",
  tags: TAGS,
  summary: "Proxy a request to a service root",
  operationId: "connections.proxy_root",
  request: { params: slugParams },
  responses: { "200": { description: "Upstream response" } },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/connections/{slug}/proxy-call",
  tags: TAGS,
  summary: "Call a service with the requested method and path",
  operationId: "connections.proxy",
  request: { params: slugParams, body: body(ProxyCallInputRef) },
  responses: { "200": { description: "Upstream response" } },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/connections/{slug}/proxy/{path}",
  tags: TAGS,
  summary: "Proxy a request to a service path",
  operationId: "connections.proxy_path",
  request: {
    params: z.object({
      slug: z.string().openapi({ param: { description: "Service slug" } }),
      path: z.string().openapi({ param: { description: "Path relative to the upstream base URL" } }),
    }),
  },
  responses: { "200": { description: "Upstream response" } },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/connections/{slug}/secret",
  tags: TAGS,
  summary: "Replace the encrypted upstream secret",
  operationId: "connections.secret_set",
  request: { params: slugParams, body: body(SecretInputRef) },
  responses: { "200": { description: "", ...json(SecretResult) } },
});

/** The `ConnectionsApi` document; `info.version` is the running server's version, as utoipa's crate version was. */
export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "omz-connections",
    description: "Omegastar Zero Connections module",
    tags: [{ name: "connections", description: "Service access catalogue and proxy" }],
  });
}
