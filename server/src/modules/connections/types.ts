// Wire types and request schemas for the Connections API.
// Core's `jsonBody` and `queryParams` extract these schemas using serde-compatible rules.
// Struct and enum names pass through the serde layer. `uuid()` and `datetime()` handle those field types, while `option()` handles `Option`.
// Missing optional fields become `undefined`; other missing fields fail, and unknown keys are ignored.
// Zod refinements and transforms do not run.

import { z } from "zod";

import { datetime, serde, uuid } from "../../core/index.ts";

// Field types

/** `Option<T>`: missing or null, both `None` (`undefined` here; read it with `?? null`). */
function option<S extends z.ZodType>(schema: S) {
  return schema.nullish();
}

/** A `#[derive(Deserialize)]` struct named `name`. */
function struct<T extends z.ZodRawShape>(name: string, shape: T) {
  return serde(z.object(shape), { name });
}

// Enums

export type AuthKind = "bearer" | "header" | "basic" | "query" | "none";
export const AuthKind = {
  ALL: ["bearer", "header", "basic", "query", "none"] as const satisfies readonly AuthKind[],
  asStr(kind: AuthKind): string {
    return kind;
  },
};

export type AccessLevel = "read" | "write";
export const AccessLevel = {
  ALL: ["read", "write"] as const satisfies readonly AccessLevel[],
  asStr(level: AccessLevel): string {
    return level;
  },
};

export type TargetKind = "person" | "group";
export const TargetKind = {
  ALL: ["person", "group"] as const satisfies readonly TargetKind[],
  asStr(kind: TargetKind): string {
    return kind;
  },
};

// Responses (fields in the Rust struct order, which is serde's output order)

export interface ConnectionSummary {
  id: string;
  name: string;
  slug: string;
  description: string;
  base_url: string;
  auth_kind: AuthKind;
  auth_parameter: string | null;
  secret_set: boolean;
  my_access: AccessLevel | null;
}

export interface ConnectionCatalog {
  items: ConnectionSummary[];
  /** The whole catalogue comes in one answer, so this is always null. */
  next_cursor: string | null;
  can_admin: boolean;
}

export interface AccessRequest {
  id: string;
  requester: string;
  connection_id: string;
  connection_slug: string;
  level: AccessLevel;
  reason: string;
  status: string;
  decided_by: string | null;
  created_at: string;
  decided_at: string | null;
  can_decide: boolean;
  /** The caller made it and it is still pending, so they may withdraw it. */
  can_withdraw: boolean;
}

export interface AccessGrant {
  id: string;
  connection_id: string;
  connection_slug: string;
  target_kind: TargetKind;
  target_id: string;
  level: AccessLevel;
  expires_at: string | null;
  created_at: string;
  revoked_at: string | null;
  can_revoke: boolean;
}

export interface Approver {
  target_kind: TargetKind;
  target_id: string;
}

export interface MyAccess {
  connection_id: string;
  connection_slug: string;
  connection_name: string;
  level: AccessLevel;
  expires_at: string | null;
}

export interface CallEntry {
  actor_id: string;
  connection_slug: string;
  method: string;
  path: string;
  status: number;
  duration_ms: number;
  created_at: string;
}

/** Approvers of a service, in the list shape `{items, next_cursor}`; `next_cursor` is always null. */
export interface ApproverPage {
  items: Approver[];
  next_cursor: string | null;
}

/** Visible access requests, newest first; `next_cursor` is always null. */
export interface RequestPage {
  items: AccessRequest[];
  next_cursor: string | null;
}

/** Visible access grants, newest first; `next_cursor` is always null. */
export interface GrantPage {
  items: AccessGrant[];
  next_cursor: string | null;
}

/** The caller's active access per service; `next_cursor` is always null. */
export interface MyAccessPage {
  items: MyAccess[];
  next_cursor: string | null;
}

/** Recent proxy calls, newest first; `next_cursor` is always null. */
export interface CallPage {
  items: CallEntry[];
  next_cursor: string | null;
}

// Request bodies and queries

// `.openapi("Name")` only names the schema for the OpenAPI document (a `$ref` to its component); parsing is unchanged.
export const authKind = serde(z.enum(AuthKind.ALL), { name: "AuthKind" }).openapi("AuthKind");
export const accessLevel = serde(z.enum(AccessLevel.ALL), { name: "AccessLevel" }).openapi("AccessLevel");
export const targetKind = serde(z.enum(TargetKind.ALL), { name: "TargetKind" }).openapi("TargetKind");

export const ConnectionInput = struct("ConnectionInput", {
  name: z.string(),
  slug: z.string(),
  description: z.string(),
  base_url: z.string(),
  auth_kind: authKind,
  auth_parameter: option(z.string()),
});
export type ConnectionInput = z.output<typeof ConnectionInput>;

export const ProxyCallInput = struct("ProxyCallInput", {
  method: z.string(),
  path: z.string(),
  query: option(z.string()),
  body: option(z.string()),
  content_type: option(z.string()),
});
export type ProxyCallInput = z.output<typeof ProxyCallInput>;

export const SecretInput = struct("SecretInput", { secret: z.string() });
export type SecretInput = z.output<typeof SecretInput>;

export const RequestInput = struct("RequestInput", {
  connection_slug: z.string(),
  level: accessLevel,
  reason: z.string(),
});
export type RequestInput = z.output<typeof RequestInput>;

export const ApprovalInput = struct("ApprovalInput", {
  level: option(accessLevel),
  expires_at: option(datetime()),
});
export type ApprovalInput = z.output<typeof ApprovalInput>;

export const GrantInput = struct("GrantInput", {
  connection_slug: z.string(),
  target_kind: targetKind,
  target_id: uuid(),
  level: accessLevel,
  expires_at: option(datetime()),
});
export type GrantInput = z.output<typeof GrantInput>;

export const ApproverSet = struct("ApproverSet", {
  people: z.array(uuid()),
  groups: z.array(uuid()),
});
export type ApproverSet = z.output<typeof ApproverSet>;

/** `Query<RequestFilter>`: query values are strings. */
export const RequestFilter = struct("RequestFilter", {
  status: option(z.string()).openapi({ param: { description: "Optional request status" } }),
});
export type RequestFilter = z.output<typeof RequestFilter>;
