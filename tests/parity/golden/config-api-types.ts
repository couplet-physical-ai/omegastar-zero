// Generated for the config API parity-sample. Do not edit.

/** Parity sample — Every field kind a config API has, for the parity checks. Rules: unique name_unique (name); never changes once set: code; status starts as draft; status moves only active → retired, draft → active, draft → retired; code is assigned by the server as PS-{n}. */
export interface ParitySample {
  id: string;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
  active: boolean | null;
  /** Code */
  code: string | null;
  due: string | null;
  /** Free-form JSON. */
  extra: unknown | null;
  /** Name — Shown as the record's title. */
  name: string;
  notes: string | null;
  owner: string | null;
  /** Parent */
  parent: string | null;
  price: number | null;
  quantity: number;
  seen_at: string | null;
  status: "draft" | "active" | "retired" | null;
  tags: Array<string> | null;
}

export interface NewParitySample {
  id?: string;
  active?: boolean;
  due?: string;
  /** Free-form JSON. */
  extra?: unknown;
  /** Name — Shown as the record's title. */
  name: string;
  notes?: string;
  owner?: string;
  /** Parent */
  parent?: string;
  price?: number;
  quantity?: number;
  seen_at?: string;
  status?: "draft" | "active" | "retired";
  tags?: Array<string>;
}

export interface ParitySamplePatch {
  active?: boolean | null;
  due?: string | null;
  /** Free-form JSON. */
  extra?: unknown | null;
  /** Name — Shown as the record's title. */
  name?: string;
  notes?: string | null;
  owner?: string | null;
  /** Parent */
  parent?: string | null;
  price?: number | null;
  quantity?: number;
  seen_at?: string | null;
  status?: "draft" | "active" | "retired" | null;
  tags?: Array<string> | null;
}

export interface ParitySamplePage {
  items: ParitySample[];
  next_cursor: string | null;
}

export type ParitySampleBatchOp =
  | { op: "create"; data: NewParitySample; ref?: string }
  | { op: "update"; id: string; patch: ParitySamplePatch; expect?: Partial<ParitySample> }
  | { op: "delete"; id: string; expect?: Partial<ParitySample> };
