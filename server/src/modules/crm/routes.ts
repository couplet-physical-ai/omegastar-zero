/**
 * The routes of the CRM module: companies, people, deals and notes, kept in the CRM engine and reached
 * through the provider seam (`provider.ts`). Each route is an operation in `openapi.ts` with the same method and path;
 * the test checks that the two stay in step. Every change writes an audit entry.
 */

import { type Context, Hono } from "hono";
import type { z } from "zod";

import {
  type AppState,
  ListQuery,
  OmzError,
  type OmzEnv,
  actorOf,
  audit,
  jsonBody,
  logger,
  pathUuid,
  queryParams,
} from "../../core/index.ts";
import { type CrmEngine, CrmEngineError, type CrmKind, type CrmListQuery, type CrmRecord } from "./engine.ts";
import { crmProvider } from "./provider.ts";
import {
  CompanyPatch,
  DealPatch,
  ListFilter,
  NewCompany,
  NewDeal,
  NewNote,
  NewPerson,
  NotePatch,
  PersonPatch,
  checkedAmount,
  checkedCurrency,
  checkedDate,
  optional,
  required,
} from "./schemas.ts";

const log = logger("omz_crm::routes");

/** Lets a caller list and read companies, people, deals and notes, and the engine's state. */
export const READ = "crm:read";
/** Lets a caller create, change and delete companies, people, deals and notes. */
export const WRITE = "crm:write";
/** Lets a caller install and remove the CRM engine. */
export const ADMIN = "crm:admin";

export const KINDS: readonly CrmKind[] = ["companies", "people", "deals", "notes"];

/** The singular a kind's audit target and not-found error name: `crm:company:<id>`. */
export const SINGULAR: Record<CrmKind, string> = { companies: "company", people: "person", deals: "deal", notes: "note" };

export const errors = {
  unavailable: (): OmzError =>
    OmzError.domain(503, "crm_unavailable", "the CRM engine is not installed or does not answer", "An admin installs it from CRM, or with `omzero crm admin install`; `omzero crm status` shows its state."),
  /** The engine answered 429: it runs, but asks for a pause. Same code, so clients treat it as any 503. */
  busy: (): OmzError => OmzError.domain(503, "crm_unavailable", "the CRM engine is busy", "Try again in a moment."),
};

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/crm/status", (c) => engineState(c));
  for (const kind of KINDS) {
    app.get(`/api/v1/crm/${kind}`, (c) => list(c, kind));
    app.post(`/api/v1/crm/${kind}`, (c) => create(c, state, kind));
    app.get(`/api/v1/crm/${kind}/:id`, (c) => read(c, kind));
    app.patch(`/api/v1/crm/${kind}/:id`, (c) => update(c, state, kind));
    app.delete(`/api/v1/crm/${kind}/:id`, (c) => remove(c, state, kind));
  }
  return app;
}

// The engine.

async function engineOf(): Promise<CrmEngine> {
  const engine = await crmProvider().engine();
  if (engine === null) throw errors.unavailable();
  return engine;
}

/**
 * An engine failure as OMZ's error. Unreachable, refused credentials and the engine's own failures are 503
 * crm_unavailable. Input the engine refuses is 400 on the field it names (as the module's own checks answer), 404
 * is not_found and 409 a conflict.
 */
export function engineError(error: unknown, kind: CrmKind): unknown {
  if (!(error instanceof CrmEngineError)) return error;
  const status = error.status;
  const message = `the CRM engine refused it: ${error.message}`.slice(0, 300);
  if (status === 404) return OmzError.notFound(SINGULAR[kind]);
  if (status === 400 || status === 422) {
    const field = (error as { field?: unknown }).field;
    return typeof field === "string" && field !== "" ? OmzError.field("invalid_field", field, message) : OmzError.badRequest("bad_request", message);
  }
  if (status === 409) return OmzError.conflict("conflict", message);
  // The 503 tells the caller only that the engine failed; the log keeps what the engine said, as it logs nothing.
  log.warn("the CRM engine failed", { kind, status, error: error.message });
  if (status === 429) return errors.busy();
  return errors.unavailable();
}

async function call<T>(kind: CrmKind, work: (engine: CrmEngine) => Promise<T>): Promise<T> {
  const engine = await engineOf();
  try {
    return await work(engine);
  } catch (error) {
    throw engineError(error, kind);
  }
}

// Reading.

async function engineState(c: Context<OmzEnv>): Promise<Response> {
  actorOf(c).require(READ);
  return c.json({ state: await crmProvider().state() });
}

async function list(c: Context<OmzEnv>, kind: CrmKind): Promise<Response> {
  actorOf(c).require(READ);
  const page = ListQuery.fromQuery(c.req.query());
  const filter = queryParams(c, ListFilter);
  const query: CrmListQuery = { limit: page.limit() };
  if (page.cursor !== undefined) query.cursor = page.cursor;
  const q = filter.q?.trim();
  if (q !== undefined && q !== "") query.q = q;
  if (kind === "deals" && filter.stage !== undefined) query.stage = filter.stage;
  // A person's company, and a deal's company and point of contact, narrow those lists as the target fields do notes.
  if ((kind === "people" || kind === "deals") && filter.company_id !== undefined) query.company_id = filter.company_id;
  if (kind === "deals" && filter.person_id !== undefined) query.person_id = filter.person_id;
  if (kind === "notes") {
    if (filter.company_id !== undefined) query.company_id = filter.company_id;
    if (filter.person_id !== undefined) query.person_id = filter.person_id;
    if (filter.deal_id !== undefined) query.deal_id = filter.deal_id;
  }
  const result = await call(kind, (engine) => engine.list(kind, query, c.req.raw.signal));
  return c.json({ items: result.items, next_cursor: result.next_cursor });
}

async function read(c: Context<OmzEnv>, kind: CrmKind): Promise<Response> {
  actorOf(c).require(READ);
  const id = pathUuid(c, "id");
  const record = await call(kind, (engine) => engine.get(kind, id, c.req.raw.signal));
  if (record === null) throw OmzError.notFound(SINGULAR[kind]);
  return c.json(record);
}

// Create, update, delete.

/** Drops the keys a body left out, so the engine only sees what the caller sent. */
function defined(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

function newInput(kind: CrmKind, body: unknown): Record<string, unknown> {
  switch (kind) {
    case "companies": {
      const b = body as z.output<typeof NewCompany>;
      return defined({ name: required("name", b.name), domain: optional(b.domain) ?? null });
    }
    case "people": {
      const b = body as z.output<typeof NewPerson>;
      return defined({
        first_name: required("first_name", b.first_name),
        last_name: optional(b.last_name) ?? "",
        email: optional(b.email) ?? null,
        phone: optional(b.phone) ?? null,
        job_title: optional(b.job_title) ?? null,
        company_id: b.company_id ?? null,
      });
    }
    case "deals": {
      const b = body as z.output<typeof NewDeal>;
      const close = optional(b.close_date);
      return defined({
        name: required("name", b.name),
        stage: b.stage ?? "new",
        amount: b.amount === undefined || b.amount === null ? null : checkedAmount(b.amount),
        currency: checkedCurrency(optional(b.currency) ?? "USD"),
        close_date: close === undefined || close === null ? null : checkedDate("close_date", close),
        company_id: b.company_id ?? null,
        person_id: b.person_id ?? null,
      });
    }
    case "notes": {
      const b = body as z.output<typeof NewNote>;
      const targets = [b.company_id, b.person_id, b.deal_id].filter((target) => target !== undefined && target !== null);
      if (targets.length !== 1) {
        throw OmzError.field("one_target", "company_id", "a note needs exactly one of company_id, person_id or deal_id");
      }
      return defined({
        title: optional(b.title) ?? "",
        body: required("body", b.body),
        company_id: b.company_id ?? null,
        person_id: b.person_id ?? null,
        deal_id: b.deal_id ?? null,
      });
    }
  }
}

function patchInput(kind: CrmKind, body: unknown): Record<string, unknown> {
  switch (kind) {
    case "companies": {
      const b = body as z.output<typeof CompanyPatch>;
      return defined({ name: b.name === undefined ? undefined : required("name", b.name), domain: optional(b.domain) });
    }
    case "people": {
      const b = body as z.output<typeof PersonPatch>;
      const last = optional(b.last_name);
      return defined({
        first_name: b.first_name === undefined ? undefined : required("first_name", b.first_name),
        last_name: last === null ? "" : last,
        email: optional(b.email),
        phone: optional(b.phone),
        job_title: optional(b.job_title),
        company_id: b.company_id,
      });
    }
    case "deals": {
      const b = body as z.output<typeof DealPatch>;
      const currency = optional(b.currency);
      const close = optional(b.close_date);
      return defined({
        name: b.name === undefined ? undefined : required("name", b.name),
        stage: b.stage,
        amount: b.amount === undefined || b.amount === null ? b.amount : checkedAmount(b.amount),
        currency: currency === undefined || currency === null ? currency : checkedCurrency(currency),
        close_date: close === undefined || close === null ? close : checkedDate("close_date", close),
        company_id: b.company_id,
        person_id: b.person_id,
      });
    }
    case "notes": {
      const b = body as z.output<typeof NotePatch>;
      const title = optional(b.title);
      return defined({ title: title === null ? "" : title, body: b.body === undefined ? undefined : required("body", b.body) });
    }
  }
}

const NEW_SCHEMA = { companies: NewCompany, people: NewPerson, deals: NewDeal, notes: NewNote } as const;
const PATCH_SCHEMA = { companies: CompanyPatch, people: PersonPatch, deals: DealPatch, notes: NotePatch } as const;

async function audited(state: AppState, c: Context<OmzEnv>, action: string, target: string, data: Record<string, unknown>): Promise<void> {
  const actor = actorOf(c);
  await state.db().sql.begin(async (tx) => {
    await audit.record(tx, actor, action, target, data);
  });
}

async function create(c: Context<OmzEnv>, state: AppState, kind: CrmKind): Promise<Response> {
  actorOf(c).require(WRITE);
  const input = newInput(kind, await jsonBody(c, NEW_SCHEMA[kind]));
  const made: CrmRecord = await call(kind, (engine) => engine.create(kind, input, c.req.raw.signal));
  await audited(state, c, `crm.${kind}.create`, `crm:${kind}:${made.id}`, { fields: Object.keys(input) });
  return c.json(made, 201);
}

async function update(c: Context<OmzEnv>, state: AppState, kind: CrmKind): Promise<Response> {
  actorOf(c).require(WRITE);
  const id = pathUuid(c, "id");
  const patch = patchInput(kind, await jsonBody(c, PATCH_SCHEMA[kind]));
  const changed = await call(kind, (engine) => engine.update(kind, id, patch, c.req.raw.signal));
  const noun = SINGULAR[kind];
  if (changed === null) throw OmzError.notFound(noun);
  await audited(state, c, `crm.${kind}.update`, `crm:${kind}:${id}`, { fields: Object.keys(patch) });
  return c.json(changed);
}

/** The note field that points at a record of `kind`; notes have none. */
const NOTE_LINK: Partial<Record<CrmKind, "company_id" | "person_id" | "deal_id">> = { companies: "company_id", people: "person_id", deals: "deal_id" };

/** The ids of every note on one record, all pages. */
async function notesOn(engine: CrmEngine, field: "company_id" | "person_id" | "deal_id", id: string, signal: AbortSignal): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const query: CrmListQuery = { limit: 200, [field]: id };
    if (cursor !== undefined) query.cursor = cursor;
    const page = await engine.list("notes", query, signal);
    for (const item of page.items) ids.push(item.id);
    if (page.next_cursor === null) return ids;
    cursor = page.next_cursor;
  }
}

/**
 * Deletes a record. A company, person or deal takes its notes with it, so no note stays without its record
 * (the engine would keep them, linked to nothing). Each deleted note has its own audit entry.
 */
async function remove(c: Context<OmzEnv>, state: AppState, kind: CrmKind): Promise<Response> {
  actorOf(c).require(WRITE);
  const id = pathUuid(c, "id");
  const signal = c.req.raw.signal;
  const link = NOTE_LINK[kind];
  const notes = await call(kind, async (engine) => {
    if (link === undefined) return [];
    if ((await engine.get(kind, id, signal)) === null) return null;
    const found = await notesOn(engine, link, id, signal);
    for (const note of found) await engine.remove("notes", note, signal);
    return found;
  });
  if (notes === null) throw OmzError.notFound(SINGULAR[kind]);
  for (const note of notes) await audited(state, c, "crm.notes.delete", `crm:notes:${note}`, { with: `crm:${kind}:${id}` });
  const gone = await call(kind, (engine) => engine.remove(kind, id, signal));
  if (!gone) throw OmzError.notFound(SINGULAR[kind]);
  await audited(state, c, `crm.${kind}.delete`, `crm:${kind}:${id}`, notes.length === 0 ? {} : { notes: notes.length });
  return c.body(null, 204);
}
