// A stand-in for the CRM engine in tests: an in-memory `CrmEngine` with the Twenty engine's semantics and no network.
// It has the same input checks and normalising, search fields and newest-first cursor paging.
// It filters by stage, link, owner and note target.
// Company domains and person emails are unique (409), and links must name a record (400).
// Links are cleared when a record goes, and a company's, person's or deal's notes are removed with it.
// There is no K3s where the tests run, so Twenty cannot start; nothing in the server imports this file.

import { randomUUID } from "node:crypto";

import {
  checkCrmInput,
  checkNoteTarget,
  CRM_DEAL_STAGES,
  CRM_KINDS,
  CrmEngineError,
  crmDefaults,
  type CrmEngine,
  type CrmKind,
  type CrmListQuery,
  type CrmPage,
  type CrmRecord,
} from "./engine.ts";

const TARGETS = ["company_id", "person_id", "deal_id"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The kind each id field points at. */
const POINTS_AT: Readonly<Record<string, CrmKind>> = { company_id: "companies", person_id: "people", deal_id: "deals" };

interface Row {
  seq: number;
  record: CrmRecord;
}

export interface FakeCrmEngineOptions {
  /** The clock for created_at and updated_at; the real time when unset. */
  now?: () => Date;
}

export class FakeCrmEngine implements CrmEngine {
  readonly #rows = new Map<CrmKind, Map<string, Row>>(CRM_KINDS.map((kind) => [kind, new Map<string, Row>()]));
  readonly #now: () => Date;
  #seq = 0;
  /** When true, every call fails as an unreachable engine does (`CrmEngineError` with status 0). */
  unreachable = false;
  /** Every call, as `<verb> <kind>`, for tests. */
  readonly calls: string[] = [];

  constructor(options: FakeCrmEngineOptions = {}) {
    this.#now = options.now ?? (() => new Date());
  }

  #enter(verb: string, kind: CrmKind, signal: AbortSignal | undefined): Map<string, Row> {
    this.calls.push(`${verb} ${kind}`);
    signal?.throwIfAborted();
    if (this.unreachable) throw new CrmEngineError(0, "The CRM engine cannot be reached.");
    const rows = this.#rows.get(kind);
    if (rows === undefined) throw new CrmEngineError(404, `The CRM engine has no ${String(kind)}.`);
    return rows;
  }

  #stamp(): string {
    return this.#now().toISOString();
  }

  /** Refuses ids that point at no record, as Twenty's foreign keys do. */
  #checkLinks(fields: Record<string, unknown>): void {
    for (const [field, kind] of Object.entries(POINTS_AT)) {
      const id = fields[field];
      if (typeof id === "string" && !this.#rows.get(kind)?.has(id)) throw new CrmEngineError(400, `${field} names no record.`, field);
    }
  }

  /** Refuses a company domain or person email another record has, as Twenty's unique fields do. */
  #checkUnique(kind: CrmKind, fields: Record<string, unknown>, self: string | null): void {
    const field = kind === "companies" ? "domain" : kind === "people" ? "email" : null;
    if (field === null || typeof fields[field] !== "string") return;
    for (const row of this.#rows.get(kind)?.values() ?? []) {
      if (row.record.id !== self && (row.record as unknown as Record<string, unknown>)[field] === fields[field]) {
        throw new CrmEngineError(409, `Another record has this ${field}.`, field);
      }
    }
  }

  list(kind: CrmKind, query: CrmListQuery, signal?: AbortSignal): Promise<CrmPage<CrmRecord>> {
    return Promise.resolve().then(() => {
      const rows = this.#enter("list", kind, signal);
      if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 200) throw new CrmEngineError(400, "limit must be an integer from 1 to 200.", "limit");
      const stage = kind === "deals" && query.stage !== undefined && query.stage !== "" ? query.stage : null;
      if (stage !== null && !(CRM_DEAL_STAGES as readonly string[]).includes(stage)) throw new CrmEngineError(400, "stage is not a deal stage.", "stage");
      let after: [string, number] | null = null;
      if (query.cursor !== undefined && query.cursor !== "") after = cursorOf(query.cursor);
      const q = query.q?.trim().toLowerCase() ?? "";
      const targets = TARGETS.filter((field) => query[field] !== undefined && query[field] !== "");
      // Notes filter by any target; a person by their company; a deal by its company and point of contact.
      const linked = kind === "notes" ? targets : kind === "people" ? targets.filter((f) => f === "company_id") : kind === "deals" ? targets.filter((f) => f !== "deal_id") : [];
      for (const field of linked) {
        if (!UUID.test(String(query[field]))) throw new CrmEngineError(400, `${field} must be a record id.`, field);
      }
      // Companies and deals narrow by their owner, an OMZ person.
      const owner = (kind === "companies" || kind === "deals") && query.owner_id !== undefined && query.owner_id !== "" ? query.owner_id : null;
      if (owner !== null && !UUID.test(owner)) throw new CrmEngineError(400, "owner_id must be a person id.", "owner_id");
      const matches = [...rows.values()]
        .filter((row) => after === null || comesAfter(row, after))
        .filter((row) => q === "" || searched(kind, row.record).some((value) => value.toLowerCase().includes(q)))
        .filter((row) => stage === null || (row.record as { stage?: string }).stage === stage)
        .filter((row) => linked.every((field) => (row.record as unknown as Record<string, unknown>)[field] === query[field]))
        .filter((row) => owner === null || (row.record as { owner_id?: string | null }).owner_id === owner)
        .toSorted(newestFirst);
      const page = matches.slice(0, query.limit);
      const last = page.at(-1);
      const more = matches.length > page.length && last !== undefined;
      return { items: page.map((row) => structuredClone(row.record)), next_cursor: more ? cursorFor(last) : null };
    });
  }

  get(kind: CrmKind, id: string, signal?: AbortSignal): Promise<CrmRecord | null> {
    return Promise.resolve().then(() => {
      const row = this.#enter("get", kind, signal).get(id);
      return row === undefined ? null : structuredClone(row.record);
    });
  }

  create(kind: CrmKind, input: Record<string, unknown>, signal?: AbortSignal): Promise<CrmRecord> {
    return Promise.resolve().then(() => {
      const rows = this.#enter("create", kind, signal);
      const whole = crmDefaults(kind, checkCrmInput(kind, input, "create"));
      if (kind === "notes") checkNoteTarget(whole);
      this.#checkLinks(whole);
      this.#checkUnique(kind, whole, null);
      const at = this.#stamp();
      const record = { ...whole, id: randomUUID(), created_at: at, updated_at: at } as unknown as CrmRecord;
      this.#seq += 1;
      rows.set(record.id, { seq: this.#seq, record });
      return structuredClone(record);
    });
  }

  update(kind: CrmKind, id: string, patch: Record<string, unknown>, signal?: AbortSignal): Promise<CrmRecord | null> {
    return Promise.resolve().then(() => {
      const rows = this.#enter("update", kind, signal);
      const fields = checkCrmInput(kind, patch, "update");
      const row = rows.get(id);
      if (row === undefined) return null;
      const whole: Record<string, unknown> = { ...row.record, ...fields };
      if (kind === "notes" && TARGETS.some((field) => Object.hasOwn(fields, field))) {
        const chosen = TARGETS.filter((field) => typeof fields[field] === "string");
        if (chosen.length === 1) for (const field of TARGETS) if (field !== chosen[0]) whole[field] = null;
        checkNoteTarget(whole);
      }
      this.#checkLinks(fields);
      this.#checkUnique(kind, fields, id);
      whole.updated_at = this.#stamp();
      row.record = whole as unknown as CrmRecord;
      return structuredClone(row.record);
    });
  }

  remove(kind: CrmKind, id: string, signal?: AbortSignal): Promise<boolean> {
    return Promise.resolve().then(() => {
      const rows = this.#enter("remove", kind, signal);
      if (!rows.delete(id)) return false;
      // A company's, person's or deal's notes go with it.
      const noteField = Object.entries(POINTS_AT).find(([, target]) => target === kind)?.[0];
      const notes = this.#rows.get("notes");
      if (noteField !== undefined && notes !== undefined) {
        for (const [noteId, row] of notes) if ((row.record as unknown as Record<string, unknown>)[noteField] === id) notes.delete(noteId);
      }
      // Links to the removed record are cleared, as Twenty's foreign keys do on a delete.
      for (const [field, target] of Object.entries(POINTS_AT)) {
        if (target !== kind) continue;
        for (const other of this.#rows.values()) {
          for (const row of other.values()) {
            const record = row.record as unknown as Record<string, unknown>;
            if (record[field] === id) record[field] = null;
          }
        }
      }
      return true;
    });
  }
}

/** Newest first, then the later-made record first. */
function newestFirst(a: Row, b: Row): number {
  return a.record.created_at === b.record.created_at ? b.seq - a.seq : a.record.created_at < b.record.created_at ? 1 : -1;
}

/** True when `row` sorts after the cursor's place. */
function comesAfter(row: Row, [createdAt, seq]: [string, number]): boolean {
  return row.record.created_at < createdAt || (row.record.created_at === createdAt && row.seq < seq);
}

function cursorFor(row: Row): string {
  return Buffer.from(JSON.stringify([row.record.created_at, row.seq])).toString("base64url");
}

function cursorOf(cursor: string): [string, number] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed) || typeof parsed[0] !== "string" || !Number.isInteger(parsed[1])) {
    throw new CrmEngineError(400, "The cursor is not one this engine gave.", "cursor");
  }
  return [parsed[0], parsed[1] as number];
}

/** The texts a list's `q` searches in, as the Twenty engine's filter does. */
function searched(kind: CrmKind, record: CrmRecord): string[] {
  const r = record as unknown as Record<string, unknown>;
  const fields = kind === "people" ? ["first_name", "last_name", "email"] : kind === "notes" ? ["title"] : ["name"];
  return fields.map((field) => r[field]).filter((value): value is string => typeof value === "string");
}
