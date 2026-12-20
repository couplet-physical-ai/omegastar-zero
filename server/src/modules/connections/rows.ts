// Database row types used by the handlers.
// `uuid` columns are lower-case text, `timestamptz` columns chrono's `DateTime<Utc>` text (see core `Db`).

export interface ConnectionRow {
  id: string;
  name: string;
  slug: string;
  description: string;
  base_url: string;
  auth_kind: string;
  auth_parameter: string | null;
  secret_ciphertext: Uint8Array | null;
}

export interface RequestRow {
  id: string;
  requester: string;
  connection_id: string;
  connection_slug: string;
  level: string;
  reason: string;
  status: string;
  decided_by: string | null;
  created_at: string;
  decided_at: string | null;
}

export interface GrantRow {
  id: string;
  connection_id: string;
  connection_slug: string;
  target_kind: string;
  target_id: string;
  level: string;
  expires_at: string | null;
  created_at: string;
  revoked_at: string | null;
}

export interface CallRow {
  actor_id: string;
  connection_slug: string;
  method: string;
  path: string;
  status: number;
  duration_ms: number;
  created_at: string;
}
