import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { HttpClient } from "../../core/index.ts";
import {
  CrmEngineError,
  GONE_KEPT,
  engineError,
  twentyContains,
  twentyFilter,
  twentyFilterValue,
  TwentyEngine,
  type CrmCompany,
  type CrmDeal,
  type CrmNote,
  type CrmPerson,
} from "./engine.ts";
import { FakeCrmEngine } from "./fake-engine.ts";

type Json = Record<string, unknown>;

// A stand-in for Twenty's REST API: the five objects the engine uses, Twenty's answer shapes and a cursor page. It
// also has the few filters the engine writes for reads it needs answered (ids, note ids and target ids). Search
// and stage filters are recorded and answered unfiltered; their text is checked on its own.
const PLURALS: Record<string, { singular: string; type: string }> = {
  companies: { singular: "company", type: "Company" },
  people: { singular: "person", type: "Person" },
  opportunities: { singular: "opportunity", type: "Opportunity" },
  notes: { singular: "note", type: "Note" },
  noteTargets: { singular: "noteTarget", type: "NoteTarget" },
};
const KEY = "test-api-key";

interface Seen {
  method: string;
  path: string;
  params: URLSearchParams;
  body: Json | null;
  auth: string | null;
}

const store = new Map<string, Map<string, Json>>();
const seen: Seen[] = [];
let failNext: { status: number; body: Json } | null = null;
/**
 * A read that lags a delete, as an engine in trouble may answer. Deleted rows stay in lists.
 * A get of one answers the old row ("stale"), or fails as Twenty fails ("fail": a 400 for an error of its own).
 * Writes see the truth.
 */
let lagging: "stale" | "fail" | null = null;
const ghosts = new Map<string, Map<string, Json>>();
/** The first request with this method and path answers this, once. */
let failOn: { method: string; path: string; status: number; body: Json } | null = null;
let counter = 0;

function uuid(): string {
  counter += 1;
  return `00000000-0000-4000-8000-${counter.toString(16).padStart(12, "0")}`;
}

function matchesFilter(row: Json, filter: string | null): boolean {
  if (filter === null) return true;
  const inList = /^(\w+)\[in\]:\[(.*)\]$/.exec(filter);
  if (inList !== null) {
    const ids = (inList[2] ?? "").split(",").map((value) => JSON.parse(value) as string);
    return ids.includes(String(row[inList[1] ?? ""]));
  }
  const eq = /^([\w.]+)\[eq\]:"([^"]*)"$/.exec(filter);
  if (eq !== null) {
    let value: unknown = row;
    for (const key of (eq[1] ?? "").split(".")) value = (value as Json | null)?.[key];
    return value === eq[2];
  }
  const and = /^and\((id\[in\]:\[[^\]]*\]),.*\)$/.exec(filter);
  if (and !== null) return matchesFilter(row, and[1] ?? null);
  return true;
}

/** What Twenty 2.74 stores for a write: an E.164 phone split into calling code and national number. */
function stored(body: Json): Json {
  const phones = body.phones as Json | undefined;
  const number = phones?.primaryPhoneNumber;
  if (typeof number !== "string" || !number.startsWith("+")) return body;
  return { ...body, phones: { primaryPhoneNumber: number.slice(2), primaryPhoneCountryCode: "US", primaryPhoneCallingCode: number.slice(0, 2), primaryPhoneCategory: null, additionalPhones: [] } };
}

/** Twenty's soft delete (`?soft_delete=true`, or its own app): the row stays with `deletedAt` set. */
function softDelete(plural: string, id: string): void {
  const row = store.get(plural)?.get(id);
  if (row === undefined) throw new Error(`no ${plural} ${id}`);
  row.deletedAt = "2026-12-20T09:00:00.000Z";
}

/**
 * A list row at `depth=1`: Twenty 2.74 embeds the records a row links to (many-to-one relations), soft-deleted ones
 * too, with their `deletedAt` (`withDeleted()` in process-nested-relations.helper.ts).
 */
function embedded(plural: string, row: Json): Json {
  if (plural !== "noteTargets") return row;
  return {
    ...row,
    note: linked("notes", row.noteId),
    targetCompany: linked("companies", row.targetCompanyId),
    targetPerson: linked("people", row.targetPersonId),
    targetOpportunity: linked("opportunities", row.targetOpportunityId),
  };
}

/** The stored row `id` of `other`, soft-deleted or not, or null. */
function linked(other: string, id: unknown): Json | null {
  return typeof id === "string" ? (store.get(other)?.get(id) ?? null) : null;
}

/** A hard delete with Twenty 2.74's cascades: note targets of the record go, links to it become null. */
function destroy(plural: string, id: string): void {
  const before = store.get(plural)?.get(id);
  if (lagging !== null && before !== undefined) ghosts.set(plural, (ghosts.get(plural) ?? new Map<string, Json>()).set(id, before));
  store.get(plural)?.delete(id);
  const links: Record<string, [string, string][]> = {
    notes: [["noteTargets", "noteId"]],
    companies: [["noteTargets", "targetCompanyId"]],
    people: [["noteTargets", "targetPersonId"]],
    opportunities: [["noteTargets", "targetOpportunityId"]],
  };
  for (const [other, field] of links[plural] ?? []) {
    for (const [rowId, row] of store.get(other) ?? []) if (row[field] === id) destroy(other, rowId);
  }
  const nulls: Record<string, [string, string][]> = {
    companies: [["people", "companyId"], ["opportunities", "companyId"]],
    people: [["opportunities", "pointOfContactId"]],
  };
  for (const [other, field] of nulls[plural] ?? []) {
    for (const row of store.get(other)?.values() ?? []) if (row[field] === id) row[field] = null;
  }
}

function answer(request: Request): Response | Promise<Response> {
  return (async () => {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter((part) => part !== "");
    const text = await request.text();
    const body = text === "" ? null : (JSON.parse(text) as Json);
    seen.push({ method: request.method, path: url.pathname, params: url.searchParams, body, auth: request.headers.get("authorization") });
    if (request.headers.get("authorization") !== `Bearer ${KEY}`) return Response.json({ statusCode: 401, messages: ["Unauthorized"] }, { status: 401 });
    if (failOn !== null && failOn.method === request.method && failOn.path === url.pathname) {
      const fail = failOn;
      failOn = null;
      return Response.json(fail.body, { status: fail.status });
    }
    if (failNext !== null) {
      const fail = failNext;
      failNext = null;
      return Response.json(fail.body, { status: fail.status });
    }
    const plural = parts[1] ?? "";
    const object = PLURALS[plural];
    if (parts[0] !== "rest" || object === undefined) return Response.json({ messages: ["no such object"] }, { status: 404 });
    const rows = store.get(plural) ?? new Map<string, Json>();
    store.set(plural, rows);
    const id = parts[2];
    const now = new Date(Date.UTC(2026, 11, 20, 6, 0, counter)).toISOString();
    if (url.searchParams.get("limit") !== null && url.searchParams.get("order_by") !== "createdAt[DescNullsLast]") {
      return Response.json({ statusCode: 400, messages: ["unordered list"] }, { status: 400 });
    }
    if (id === undefined && request.method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? "60");
      const after = url.searchParams.get("starting_after");
      const all = [...rows.values(), ...(ghosts.get(plural)?.values() ?? [])].filter((row) => matchesFilter(row, url.searchParams.get("filter")));
      const start = after === null ? 0 : all.findIndex((row) => row.id === Buffer.from(after, "base64").toString()) + 1;
      const page = all.slice(start, start + limit);
      const end = page.at(-1);
      return Response.json({
        data: { [plural]: url.searchParams.get("depth") === "1" ? page.map((row) => embedded(plural, row)) : page },
        pageInfo: { hasNextPage: start + limit < all.length, startCursor: null, endCursor: end === undefined ? null : Buffer.from(String(end.id)).toString("base64") },
        totalCount: all.length,
      });
    }
    if (id === undefined && request.method === "DELETE") {
      const filter = url.searchParams.get("filter");
      if (filter === null) return Response.json({ statusCode: 400, messages: ["Filters are mandatory for bulk destroy operations."] }, { status: 400 });
      const gone = [...rows.values()].filter((row) => matchesFilter(row, filter));
      for (const row of gone) destroy(plural, String(row.id));
      return Response.json({ data: { [`delete${object.type}s`]: gone.map((row) => ({ id: row.id })) } });
    }
    if (plural === "noteTargets" && body !== null && ["companyId", "personId", "opportunityId"].some((field) => field in body)) {
      return Response.json({ statusCode: 400, error: "BadRequestException", messages: ['Object noteTarget doesn\'t have any "companyId" field.'] }, { status: 400 });
    }
    if (id === undefined && request.method === "POST") {
      const row = { id: uuid(), createdAt: now, updatedAt: now, deletedAt: null, ...stored(body ?? {}) };
      rows.set(String(row.id), row);
      return Response.json({ data: { [`create${object.type}`]: row } }, { status: 201 });
    }
    const row = id === undefined ? undefined : rows.get(id);
    const ghost = id === undefined ? undefined : ghosts.get(plural)?.get(id);
    if (row === undefined && ghost !== undefined && request.method === "GET") {
      if (lagging === "stale") return Response.json({ data: { [object.singular]: ghost } });
      return Response.json({ statusCode: 400, error: "BadRequestException", messages: ["Connection terminated unexpectedly"] }, { status: 400 });
    }
    if (row === undefined) return Response.json({ statusCode: 404, messages: ["Record not found"] }, { status: 404 });
    if (request.method === "GET") return Response.json({ data: { [object.singular]: row } });
    if (request.method === "PATCH") {
      const next = { ...row, ...stored(body ?? {}), updatedAt: now };
      rows.set(String(row.id), next);
      return Response.json({ data: { [`update${object.type}`]: next } });
    }
    if (request.method === "DELETE") {
      destroy(plural, String(row.id));
      return Response.json({ data: { [`delete${object.type}`]: { id: row.id } } });
    }
    return Response.json({ messages: ["method"] }, { status: 405 });
  })();
}

let server: ReturnType<typeof Bun.serve> | null = null;
let engine: TwentyEngine;

beforeAll(() => {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
  engine = new TwentyEngine({ baseUrl: `http://127.0.0.1:${server.port}/`, apiKey: KEY, http: new HttpClient({}) });
});

afterAll(async () => {
  await server?.stop(true);
});

beforeEach(() => {
  store.clear();
  seen.length = 0;
  failNext = null;
  failOn = null;
  lagging = null;
  ghosts.clear();
});

function last(method: string, path: string): Seen {
  const found = seen.filter((one) => one.method === method && one.path === path).at(-1);
  if (found === undefined) throw new Error(`no ${method} ${path}`);
  return found;
}

describe("TwentyEngine", () => {
  test("companies map both ways and send the API key", async () => {
    const made = await engine.create("companies", { name: " Example Corp ", domain: "https://www.Example.com/about" });
    const sent = last("POST", "/rest/companies");
    expect(sent.auth).toBe(`Bearer ${KEY}`);
    expect(sent.body).toEqual({ name: "Example Corp", domainName: { primaryLinkUrl: "example.com" } });
    expect(made).toMatchObject({ name: "Example Corp", domain: "example.com" });
    expect(Object.keys(made).toSorted()).toEqual(["created_at", "domain", "id", "name", "owner_id", "updated_at"]);
    expect(made).toMatchObject({ owner_id: null });
    expect(await engine.get("companies", made.id)).toEqual(made);
    const changed = await engine.update("companies", made.id, { domain: null });
    expect(last("PATCH", `/rest/companies/${made.id}`).body).toEqual({ domainName: { primaryLinkUrl: "" } });
    expect(changed).toMatchObject({ name: "Example Corp", domain: null });
  });

  test("people map name, email, phone, job title and company", async () => {
    const company = await engine.create("companies", { name: "Example Corp" });
    const made = (await engine.create("people", { first_name: "Ada", last_name: "Example", email: "Ada@Example.com", phone: "+1 (202) 555-0199", job_title: "Buyer", company_id: company.id })) as CrmPerson;
    expect(last("POST", "/rest/people").body).toEqual({
      name: { firstName: "Ada", lastName: "Example" },
      emails: { primaryEmail: "ada@example.com" },
      phones: { primaryPhoneNumber: "+12025550199" },
      jobTitle: "Buyer",
      companyId: company.id,
    });
    expect(made).toMatchObject({ first_name: "Ada", last_name: "Example", email: "ada@example.com", phone: "+12025550199", job_title: "Buyer", company_id: company.id });
    // A partial name update writes the whole name, so the other half stays.
    const changed = await engine.update("people", made.id, { last_name: "Sample", company_id: null, phone: null, job_title: null });
    expect(last("PATCH", `/rest/people/${made.id}`).body).toEqual({
      name: { firstName: "Ada", lastName: "Sample" },
      companyId: null,
      phones: { primaryPhoneNumber: "", primaryPhoneCountryCode: "", primaryPhoneCallingCode: "" },
      jobTitle: "",
    });
    expect(changed).toMatchObject({ first_name: "Ada", last_name: "Sample", company_id: null, phone: null, job_title: null });
    const refused = await engine.create("people", { first_name: "Ada", phone: "555 0100" }).catch((caught: unknown) => caught);
    expect(refused).toMatchObject({ status: 400, field: "phone" });
  });

  test("deals map stage, amount, currency, close date and links", async () => {
    const made = (await engine.create("deals", { name: "Renewal", amount: 1200.5, close_date: "2027-01-31" })) as CrmDeal;
    expect(last("POST", "/rest/opportunities").body).toEqual({ name: "Renewal", stage: "NEW", amount: { amountMicros: 1_200_500_000, currencyCode: "USD" }, closeDate: "2027-01-31T00:00:00.000Z" });
    expect(made).toMatchObject({ name: "Renewal", stage: "new", amount: 1200.5, currency: "USD", close_date: "2027-01-31", company_id: null, person_id: null });
    const changed = await engine.update("deals", made.id, { stage: "proposal", currency: "EUR" });
    expect(last("PATCH", `/rest/opportunities/${made.id}`).body).toEqual({ stage: "PROPOSAL", amount: { amountMicros: 1_200_500_000, currencyCode: "EUR" } });
    expect(changed).toMatchObject({ stage: "proposal", amount: 1200.5, currency: "EUR" });
  });

  test("notes write their body and exactly one target, and read the target back", async () => {
    const company = await engine.create("companies", { name: "Example Corp" });
    const made = (await engine.create("notes", { title: "Call", body: "Spoke with Ada.", company_id: company.id })) as CrmNote;
    expect(last("POST", "/rest/notes").body).toEqual({ title: "Call", bodyV2: { markdown: "Spoke with Ada." } });
    expect(last("POST", "/rest/noteTargets").body).toEqual({ noteId: made.id, targetCompanyId: company.id, targetPersonId: null, targetOpportunityId: null });
    expect(made).toMatchObject({ title: "Call", body: "Spoke with Ada.", company_id: company.id, person_id: null, deal_id: null });
    expect(await engine.get("notes", made.id)).toMatchObject({ company_id: company.id });
    const listed = await engine.list("notes", { limit: 10, company_id: company.id });
    expect(listed.items.map((item) => item.id)).toEqual([made.id]);
    expect(last("GET", "/rest/noteTargets").params.get("filter")).toBe(`targetCompanyId[eq]:"${company.id}"`);
    // Removing the company removes its notes.
    expect(await engine.remove("companies", company.id)).toBe(true);
    expect(await engine.get("notes", made.id)).toBeNull();
    expect(last("DELETE", "/rest/notes").params.get("filter")).toBe(`id[in]:["${made.id}"]`);
  });

  test("a 404 reads as null and false; a missing engine is status 0", async () => {
    const id = "00000000-0000-4000-8000-0000000000ff";
    expect(await engine.get("companies", id)).toBeNull();
    expect(await engine.update("companies", id, { name: "X" })).toBeNull();
    expect(await engine.remove("companies", id)).toBe(false);
    failNext = { status: 500, body: { messages: ["boom"] } };
    const error = await engine.list("companies", { limit: 5 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CrmEngineError);
    expect((error as CrmEngineError).status).toBe(500);
    const gone = new TwentyEngine({ baseUrl: "http://127.0.0.1:1", apiKey: KEY, http: new HttpClient({}) });
    const down = await gone.list("companies", { limit: 5 }).catch((caught: unknown) => caught);
    expect((down as CrmEngineError).status).toBe(0);
  });

  test("search and stage filters use Twenty's filter grammar with escaped values", () => {
    expect(twentyFilter("companies", { q: " Example " })).toBe('name[ilike]:"%Example%"');
    expect(twentyFilter("people", { q: "ada" })).toBe('or(name.firstName[ilike]:"%ada%",name.lastName[ilike]:"%ada%",emails.primaryEmail[ilike]:"%ada%")');
    expect(twentyFilter("deals", { q: "x", stage: "meeting" })).toBe('and(name[ilike]:"%x%",stage[eq]:"MEETING")');
    expect(twentyFilter("deals", { stage: "customer" })).toBe('stage[eq]:"CUSTOMER"');
    expect(twentyFilter("notes", { q: "call" })).toBe('title[ilike]:"%call%"');
    expect(twentyFilter("companies", {})).toBeNull();
    // A person's company and a deal's company and point of contact narrow their lists; companies have neither.
    const C = "00000000-0000-4000-8000-000000000001";
    const P = "00000000-0000-4000-8000-000000000002";
    expect(twentyFilter("people", { company_id: C })).toBe(`companyId[eq]:"${C}"`);
    expect(twentyFilter("deals", { q: "x", company_id: C, person_id: P })).toBe(`and(name[ilike]:"%x%",companyId[eq]:"${C}",pointOfContactId[eq]:"${P}")`);
    expect(twentyFilter("people", { person_id: P })).toBeNull();
    expect(twentyFilter("companies", { company_id: C })).toBeNull();
    expect(() => twentyFilter("deals", { person_id: 'x" or 1' })).toThrow();
    // LIKE wildcards and backslashes match themselves; the quote is the kind the text does not hold.
    expect(twentyContains("50%_off\\")).toBe('"%50\\%\\_off\\\\%"');
    expect(twentyContains('say "hi"')).toBe(`'%say "hi"%'`);
    expect(twentyContains("O'Brien")).toBe(`"%O'Brien%"`);
    expect(twentyContains(`a"b'c`)).toBe(`"%a_b'c%"`);
    expect(twentyContains("a,b)(c[d]")).toBe('"%a,b)(c[d]%"');
    expect(twentyFilterValue("00000000-0000-4000-8000-000000000001")).toBe('"00000000-0000-4000-8000-000000000001"');
  });

  test("lists page with Twenty's cursor, newest first, and send search and stage filters", async () => {
    for (const name of ["A", "B", "C", "D", "E"]) await engine.create("companies", { name });
    const first = await engine.list("companies", { limit: 2 });
    const sent = last("GET", "/rest/companies");
    expect(sent.params.get("limit")).toBe("2");
    expect(sent.params.get("order_by")).toBe("createdAt[DescNullsLast]");
    expect(sent.params.get("starting_after")).toBeNull();
    expect(first.items.map((item) => (item as CrmCompany).name)).toEqual(["A", "B"]);
    expect(first.next_cursor).not.toBeNull();
    const second = await engine.list("companies", { limit: 2, cursor: first.next_cursor ?? "" });
    expect(last("GET", "/rest/companies").params.get("starting_after")).toBe(first.next_cursor);
    expect(second.items.map((item) => (item as CrmCompany).name)).toEqual(["C", "D"]);
    const third = await engine.list("companies", { limit: 2, cursor: second.next_cursor ?? "" });
    expect(third.items.map((item) => (item as CrmCompany).name)).toEqual(["E"]);
    expect(third.next_cursor).toBeNull();
    await engine.list("people", { limit: 5, q: "ada" });
    expect(last("GET", "/rest/people").params.get("filter")).toBe('or(name.firstName[ilike]:"%ada%",name.lastName[ilike]:"%ada%",emails.primaryEmail[ilike]:"%ada%")');
    await engine.list("deals", { limit: 5, stage: "proposal" });
    expect(last("GET", "/rest/opportunities").params.get("filter")).toBe('stage[eq]:"PROPOSAL"');
    const badStage = await engine.list("deals", { limit: 5, stage: "won" }).catch((caught: unknown) => caught);
    expect(badStage).toMatchObject({ status: 400, field: "stage" });
    const badLimit = await engine.list("deals", { limit: 0 }).catch((caught: unknown) => caught);
    expect(badLimit).toMatchObject({ status: 400, field: "limit" });
  });

  test("deals link a company and a contact and clear amount, date and links with null", async () => {
    const company = await engine.create("companies", { name: "Example Corp" });
    const person = await engine.create("people", { first_name: "Ada" });
    const made = (await engine.create("deals", { name: "Pilot", stage: "meeting", amount: 99.99, currency: "eur", company_id: company.id, person_id: person.id })) as CrmDeal;
    expect(last("POST", "/rest/opportunities").body).toEqual({
      name: "Pilot",
      stage: "MEETING",
      amount: { amountMicros: 99_990_000, currencyCode: "EUR" },
      companyId: company.id,
      pointOfContactId: person.id,
    });
    expect(made).toMatchObject({ stage: "meeting", amount: 99.99, currency: "EUR", close_date: null, company_id: company.id, person_id: person.id });
    const cleared = await engine.update("deals", made.id, { amount: null, close_date: null, person_id: null });
    expect(last("PATCH", `/rest/opportunities/${made.id}`).body).toEqual({ amount: { amountMicros: null, currencyCode: "EUR" }, closeDate: null, pointOfContactId: null });
    expect(cleared).toMatchObject({ amount: null, currency: "EUR", close_date: null, company_id: company.id, person_id: null });
  });

  test("owners map both ways as Twenty's omzOwnerId on companies and deals, and null clears them", async () => {
    const ADA = "0193f1a2-0000-7000-8000-00000000ada0";
    const BEA = "0193f1a2-0000-7000-8000-00000000bea0";
    const company = (await engine.create("companies", { name: "Example Corp", owner_id: ADA })) as CrmCompany;
    expect(last("POST", "/rest/companies").body).toEqual({ name: "Example Corp", omzOwnerId: ADA });
    expect(company.owner_id).toBe(ADA);
    expect(await engine.get("companies", company.id)).toMatchObject({ owner_id: ADA });
    // No owner is Twenty's default: a create without one does not name the field, so it works before the field exists.
    const plain = (await engine.create("companies", { name: "Sample Inc", owner_id: null })) as CrmCompany;
    expect(last("POST", "/rest/companies").body).toEqual({ name: "Sample Inc" });
    expect(plain.owner_id).toBeNull();
    const deal = (await engine.create("deals", { name: "Pilot", owner_id: BEA, company_id: company.id })) as CrmDeal;
    expect(last("POST", "/rest/opportunities").body).toEqual({ name: "Pilot", stage: "NEW", amount: { amountMicros: null, currencyCode: "USD" }, companyId: company.id, omzOwnerId: BEA });
    expect(deal.owner_id).toBe(BEA);
    const handed = await engine.update("deals", deal.id, { owner_id: ADA });
    expect(last("PATCH", `/rest/opportunities/${deal.id}`).body).toEqual({ omzOwnerId: ADA });
    expect(handed).toMatchObject({ owner_id: ADA, name: "Pilot", company_id: company.id });
    const renamed = await engine.update("deals", deal.id, { name: "Pilot 2" });
    expect(last("PATCH", `/rest/opportunities/${deal.id}`).body).toEqual({ name: "Pilot 2" });
    expect(renamed).toMatchObject({ owner_id: ADA });
    const cleared = await engine.update("companies", company.id, { owner_id: null });
    expect(last("PATCH", `/rest/companies/${company.id}`).body).toEqual({ omzOwnerId: null });
    expect(cleared).toMatchObject({ owner_id: null, name: "Example Corp" });
    // People and notes have no owner: the field is not theirs, so it never reaches Twenty.
    await engine.create("people", { first_name: "Ada", owner_id: ADA });
    expect(last("POST", "/rest/people").body).toEqual({ name: { firstName: "Ada", lastName: "" } });
    expect(await engine.create("companies", { name: "X", owner_id: "ada" }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "owner_id" });
  });

  test("an owner list filter goes to Twenty as omzOwnerId[eq] and keeps only that owner's records", async () => {
    const ADA = "0193f1a2-0000-7000-8000-00000000ada0";
    const BEA = "0193f1a2-0000-7000-8000-00000000bea0";
    const mine = await engine.create("deals", { name: "Mine", owner_id: ADA });
    await engine.create("deals", { name: "Hers", owner_id: BEA });
    await engine.create("deals", { name: "Nobody's" });
    const listed = await engine.list("deals", { limit: 10, owner_id: ADA });
    expect(last("GET", "/rest/opportunities").params.get("filter")).toBe(`omzOwnerId[eq]:"${ADA}"`);
    expect(listed.items.map((item) => item.id)).toEqual([mine.id]);
    const company = await engine.create("companies", { name: "Example Corp", owner_id: BEA });
    expect((await engine.list("companies", { limit: 10, owner_id: BEA })).items.map((item) => item.id)).toEqual([company.id]);
    expect(last("GET", "/rest/companies").params.get("filter")).toBe(`omzOwnerId[eq]:"${BEA}"`);
    expect(twentyFilter("deals", { q: "x", stage: "new", owner_id: ADA })).toBe(`and(name[ilike]:"%x%",stage[eq]:"NEW",omzOwnerId[eq]:"${ADA}")`);
    expect(twentyFilter("people", { owner_id: ADA })).toBeNull();
    expect(twentyFilter("notes", { owner_id: ADA })).toBeNull();
    expect(() => twentyFilter("companies", { owner_id: 'x" or 1' })).toThrow();
    expect(await engine.list("companies", { limit: 1, owner_id: "nope" }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "owner_id" });
  });

  test("Twenty's answers about the owner field: missing reads as not ready, a refused value names owner_id", () => {
    // As Twenty v2.74.0 answers a write or filter on an object without the field, and a value that is no UUID.
    const missing = engineError(400, { statusCode: 400, error: "BadRequestException", messages: ['Object company doesn\'t have any "omzOwnerId" field.'] });
    expect(missing).toMatchObject({ status: 503, field: undefined });
    const refused = engineError(400, { statusCode: 400, error: "BadRequestException", messages: ["Invalid UUID value 'nope' for field \"omzOwnerId\""] });
    expect(refused).toMatchObject({ status: 400, field: "owner_id" });
  });

  test("Twenty's own answers map to OMZ shapes: empty strings, datetimes and micros as text", async () => {
    const now = "2026-12-20T06:26:04.571Z";
    store.set(
      "opportunities",
      new Map([
        [
          "00000000-0000-4000-8000-00000000aaaa",
          {
            id: "00000000-0000-4000-8000-00000000aaaa",
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
            name: "Seeded",
            stage: "PROPOSAL",
            amount: { amountMicros: "2500000000", currencyCode: "" },
            closeDate: "2026-01-31T16:25:00.000Z",
            companyId: null,
            pointOfContactId: null,
            position: 0,
          },
        ],
      ]),
    );
    store.set(
      "people",
      new Map([
        [
          "00000000-0000-4000-8000-00000000bbbb",
          {
            id: "00000000-0000-4000-8000-00000000bbbb",
            createdAt: now,
            updatedAt: now,
            name: { firstName: "Bob", lastName: "" },
            emails: { primaryEmail: "", additionalEmails: [] },
            phones: { primaryPhoneNumber: "", primaryPhoneCountryCode: "", primaryPhoneCallingCode: "" },
            jobTitle: "",
            companyId: null,
          },
        ],
      ]),
    );
    expect(await engine.get("deals", "00000000-0000-4000-8000-00000000aaaa")).toEqual({
      id: "00000000-0000-4000-8000-00000000aaaa",
      name: "Seeded",
      stage: "proposal",
      amount: 2500,
      currency: null,
      close_date: "2026-01-31",
      company_id: null,
      person_id: null,
      owner_id: null,
      created_at: now,
      updated_at: now,
    });
    expect(await engine.get("people", "00000000-0000-4000-8000-00000000bbbb")).toEqual({
      id: "00000000-0000-4000-8000-00000000bbbb",
      first_name: "Bob",
      last_name: "",
      email: null,
      phone: null,
      job_title: null,
      company_id: null,
      created_at: now,
      updated_at: now,
    });
  });

  test("a note moves to another record, lists with its target, and keeps exactly one", async () => {
    const company = await engine.create("companies", { name: "Example Corp" });
    const deal = await engine.create("deals", { name: "Pilot" });
    const note = (await engine.create("notes", { body: "First", company_id: company.id })) as CrmNote;
    expect(note.title).toBe("");
    const moved = await engine.update("notes", note.id, { deal_id: deal.id, title: "Moved" });
    const target = [...(store.get("noteTargets")?.values() ?? [])][0];
    expect(last("PATCH", `/rest/noteTargets/${String(target?.id)}`).body).toEqual({ targetCompanyId: null, targetPersonId: null, targetOpportunityId: deal.id });
    expect(moved).toMatchObject({ title: "Moved", body: "First", company_id: null, person_id: null, deal_id: deal.id });
    const all = await engine.list("notes", { limit: 10 });
    expect(all.items).toEqual([moved as CrmNote]);
    expect(last("GET", "/rest/noteTargets").params.get("filter")).toBe(`noteId[in]:["${note.id}"]`);
    expect((await engine.list("notes", { limit: 10, deal_id: deal.id })).items.map((item) => item.id)).toEqual([note.id]);
    expect((await engine.list("notes", { limit: 10, company_id: company.id })).items).toEqual([]);
    expect((await engine.list("notes", { limit: 10, company_id: company.id, deal_id: deal.id })).items).toEqual([]);
    expect(await engine.list("notes", { limit: 10, deal_id: "nope" }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "deal_id" });
    const orphan = await engine.update("notes", note.id, { deal_id: null }).catch((caught: unknown) => caught);
    expect(orphan).toMatchObject({ status: 400 });
    const two = await engine.create("notes", { body: "x", company_id: company.id, deal_id: deal.id }).catch((caught: unknown) => caught);
    expect(two).toMatchObject({ status: 400 });
    const none = await engine.create("notes", { body: "x" }).catch((caught: unknown) => caught);
    expect(none).toMatchObject({ status: 400 });
    expect(await engine.remove("notes", note.id)).toBe(true);
    expect(store.get("noteTargets")?.size).toBe(0);
    expect(await engine.remove("notes", note.id)).toBe(false);
  });

  test("a note whose target fails to save is taken back out", async () => {
    const company = await engine.create("companies", { name: "Example Corp" });
    const realPost = store.get("noteTargets");
    expect(realPost).toBeUndefined();
    let calls = 0;
    const failing = new TwentyEngine({
      baseUrl: `http://127.0.0.1:${server?.port}`,
      apiKey: KEY,
      http: {
        fetch: (url, init) => {
          calls += 1;
          if (url.includes("/rest/noteTargets") && init.method === "POST") return Promise.resolve(Response.json({ statusCode: 500, messages: ["boom"] }, { status: 500 }));
          return new HttpClient({}).fetch(url, init);
        },
      },
    });
    const error = await failing.create("notes", { body: "x", company_id: company.id }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 500 });
    // The link check, the note, the refused target, and the note taken back out.
    expect(calls).toBe(4);
    expect(store.get("notes")?.size).toBe(0);
  });

  test("links must name a record and domains and emails stay unique, checked before the write", async () => {
    const missing = "00000000-0000-4000-8000-000000000999";
    expect(await engine.create("people", { first_name: "Ada", company_id: missing }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "company_id" });
    expect(await engine.create("notes", { body: "x", deal_id: missing }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "deal_id" });
    expect(seen.filter((one) => one.method === "POST")).toEqual([]);
    const company = await engine.create("companies", { name: "Example Corp", domain: "example.com" });
    const again = await engine.create("companies", { name: "Other", domain: "https://example.com" }).catch((caught: unknown) => caught);
    expect(again).toMatchObject({ status: 409, field: "domain" });
    expect(last("GET", "/rest/companies").params.get("filter")).toBe('domainName.primaryLinkUrl[eq]:"example.com"');
    expect(await engine.update("companies", company.id, { domain: "example.com" })).toMatchObject({ domain: "example.com" });
    const ada = await engine.create("people", { first_name: "Ada", email: "ada@example.com" });
    const bob = await engine.create("people", { first_name: "Bob" });
    expect(await engine.update("people", bob.id, { email: "ADA@example.com" }).catch((caught: unknown) => caught)).toMatchObject({ status: 409, field: "email" });
    expect(await engine.update("people", ada.id, { email: "ada@example.com", first_name: "Ada" })).toMatchObject({ email: "ada@example.com" });
  });

  test("errors keep Twenty's status, name the field of a 400 and make duplicates 409", async () => {
    failNext = { status: 400, body: { statusCode: 400, error: "Error", messages: ["Provided phone number is invalid 2025550"], code: "INVALID_PHONE_NUMBER" } };
    const phone = await engine.create("people", { first_name: "Ada", phone: "+1 202 555 0" }).catch((caught: unknown) => caught);
    expect(phone).toBeInstanceOf(CrmEngineError);
    expect(phone).toMatchObject({ status: 400, field: "phone" });
    failNext = { status: 401, body: { statusCode: 401, messages: ["Token invalid."], error: "UNAUTHENTICATED" } };
    expect(await engine.list("people", { limit: 1 }).catch((caught: unknown) => caught)).toMatchObject({ status: 401 });
    failNext = { status: 403, body: { statusCode: 403, messages: ["Missing authentication token"] } };
    expect(await engine.get("people", "00000000-0000-4000-8000-0000000000ff").catch((caught: unknown) => caught)).toMatchObject({ status: 403 });
    expect(engineError(400, { messages: ['Invalid value "WON" for field "stage". Valid values are: NEW'] })).toMatchObject({ status: 400, field: "stage" });
    expect(engineError(400, { messages: ["A duplicate entry was detected"], code: "DUPLICATE_ENTRY_DETECTED" })).toMatchObject({ status: 409 });
    expect(engineError(502, "not json")).toMatchObject({ status: 502, field: undefined });
    // The key never shows in an error.
    expect(String((phone as Error).message)).not.toContain(KEY);
  });

  test("a read or a delete the engine fails with a 4xx is the engine failing, never the caller's 400", async () => {
    // Twenty 2.74's REST filter answers any error that is no HTTP exception (a database error among them) with 400.
    // The answer carries the error's name and message, and Twenty logs nothing
    // (rest-api-exception.filter.ts, http-exception-handler.service.ts).
    const company = await engine.create("companies", { name: "Example Corp", domain: "example.com" });
    const internal = { statusCode: 400, error: "BadRequestException", messages: ["Connection terminated unexpectedly"] };
    failOn = { method: "GET", path: `/rest/companies/${company.id}`, status: 400, body: internal };
    const failed = await engine.get("companies", company.id).catch((caught: unknown) => caught);
    expect(failed).toMatchObject({ status: 502, field: undefined });
    // The engine's own words go along, for the log.
    expect(String((failed as Error).message)).toContain("Connection terminated unexpectedly");
    failOn = { method: "GET", path: "/rest/companies", status: 400, body: { statusCode: 400, error: "TypeError", messages: ["domain cache is gone"] } };
    expect(await engine.list("companies", { limit: 5, q: "Example" }).catch((caught: unknown) => caught)).toMatchObject({ status: 502, field: undefined });
    failOn = { method: "DELETE", path: `/rest/companies/${company.id}`, status: 400, body: internal };
    expect(await engine.remove("companies", company.id).catch((caught: unknown) => caught)).toMatchObject({ status: 502 });
    failOn = { method: "GET", path: `/rest/companies/${company.id}`, status: 409, body: { statusCode: 409, messages: ["stock"] } };
    expect(await engine.get("companies", company.id).catch((caught: unknown) => caught)).toMatchObject({ status: 502 });
    // The key and a pause keep their statuses; a write keeps the engine's refusal of the caller's input.
    for (const status of [401, 403, 429]) {
      failOn = { method: "GET", path: `/rest/companies/${company.id}`, status, body: { statusCode: status, messages: ["no"] } };
      expect(await engine.get("companies", company.id).catch((caught: unknown) => caught)).toMatchObject({ status });
    }
    failOn = { method: "POST", path: "/rest/people", status: 400, body: { statusCode: 400, error: "Error", messages: ["Provided phone number is invalid 2025550"], code: "INVALID_PHONE_NUMBER" } };
    expect(await engine.create("people", { first_name: "Ada", phone: "+1 202 555 0" }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "phone" });
    // Nothing was lost: the record is there and goes on the next delete.
    expect(await engine.get("companies", company.id)).toMatchObject({ id: company.id });
    expect(await engine.remove("companies", company.id)).toBe(true);
  });

  test("an aborted call is the caller's abort, not an unreachable engine", async () => {
    const controller = new AbortController();
    controller.abort();
    const error = await engine.list("companies", { limit: 1 }, controller.signal).catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(CrmEngineError);
  });

  test("ids that are no uuid are not found without a call", async () => {
    expect(await engine.get("companies", "nope")).toBeNull();
    expect(await engine.update("companies", "nope", { name: "X" })).toBeNull();
    expect(await engine.remove("companies", "nope")).toBe(false);
    expect(seen).toEqual([]);
  });
});

// Twenty answers a soft-deleted record (`deletedAt` set) on a GET by id, and in a list when asked with a deletedAt
// filter; its app and `?soft_delete=true` make them. The stand-in hands them out everywhere, so each read path shows
// that OMZ never counts one, whatever Twenty filters.
/** The ids of a page, in order. */
function idsOf(page: { items: { id: string }[] }): string[] {
  return page.items.map((item) => item.id);
}

describe("TwentyEngine and soft-deleted records", () => {
  const PATCH: Record<string, Record<string, unknown>> = { companies: { name: "X" }, people: { first_name: "X" }, deals: { name: "X" }, notes: { body: "X" } };

  test("a get answers none, so the route answers 404; an update or a remove sends nothing", async () => {
    const company = await engine.create("companies", { name: "Example Corp" });
    const made = {
      companies: company,
      people: await engine.create("people", { first_name: "Ada" }),
      deals: await engine.create("deals", { name: "Pilot" }),
      notes: await engine.create("notes", { body: "x", company_id: company.id }),
    };
    const plural = { companies: "companies", people: "people", deals: "opportunities", notes: "notes" } as const;
    for (const kind of ["people", "deals", "notes", "companies"] as const) softDelete(plural[kind], made[kind].id);
    seen.length = 0;
    for (const kind of ["companies", "people", "deals", "notes"] as const) {
      expect(await engine.get(kind, made[kind].id), kind).toBeNull();
      expect(await engine.update(kind, made[kind].id, PATCH[kind] ?? {}), kind).toBeNull();
      expect(await engine.remove(kind, made[kind].id), kind).toBe(false);
    }
    // Twenty was asked, and answered each record with its deletedAt; nothing was written.
    expect(seen.filter((one) => one.method === "GET").length).toBeGreaterThanOrEqual(12);
    expect(seen.filter((one) => one.method !== "GET")).toEqual([]);
  });

  test("lists, search and the company and contact filters leave soft-deleted records out", async () => {
    const keep = await engine.create("companies", { name: "Example Kept" });
    const gone = await engine.create("companies", { name: "Example Gone" });
    const ada = await engine.create("people", { first_name: "Ada", company_id: keep.id });
    const bob = await engine.create("people", { first_name: "Bob", company_id: keep.id });
    const live = await engine.create("deals", { name: "Example live", company_id: keep.id, person_id: ada.id });
    const dead = await engine.create("deals", { name: "Example dead", company_id: keep.id, person_id: ada.id });
    softDelete("companies", gone.id);
    softDelete("people", bob.id);
    softDelete("opportunities", dead.id);
    expect(idsOf(await engine.list("companies", { limit: 50 }))).toEqual([keep.id]);
    expect(idsOf(await engine.list("companies", { limit: 50, q: "Example" }))).toEqual([keep.id]);
    expect(idsOf(await engine.list("people", { limit: 50, q: "a" }))).toEqual([ada.id]);
    expect(idsOf(await engine.list("people", { limit: 50, company_id: keep.id }))).toEqual([ada.id]);
    expect(idsOf(await engine.list("deals", { limit: 50, company_id: keep.id }))).toEqual([live.id]);
    expect(idsOf(await engine.list("deals", { limit: 50, person_id: ada.id }))).toEqual([live.id]);
    expect(idsOf(await engine.list("deals", { limit: 50, q: "Example", stage: "new" }))).toEqual([live.id]);
    // The stand-in did hand the soft-deleted rows out: OMZ left them out.
    expect(last("GET", "/rest/companies").params.get("filter")).toBe('name[ilike]:"%Example%"');
  });

  test("a note target whose record or note is soft-deleted counts as none", async () => {
    const keep = await engine.create("companies", { name: "Example Kept" });
    const gone = await engine.create("companies", { name: "Example Gone" });
    const onGone = (await engine.create("notes", { body: "on the gone company", company_id: gone.id })) as CrmNote;
    const onKeep = (await engine.create("notes", { body: "on the kept company", company_id: keep.id })) as CrmNote;
    const deadNote = (await engine.create("notes", { body: "soft-deleted note", company_id: keep.id })) as CrmNote;
    softDelete("companies", gone.id);
    softDelete("notes", deadNote.id);
    // Twenty's own note delete hook soft-deletes the note's targets too; this one points at a live company.
    const deadTarget = [...(store.get("noteTargets")?.values() ?? [])].find((row) => row.noteId === deadNote.id);
    softDelete("noteTargets", String(deadTarget?.id));
    expect(idsOf(await engine.list("notes", { limit: 50, company_id: gone.id }))).toEqual([]);
    expect(idsOf(await engine.list("notes", { limit: 50, company_id: keep.id }))).toEqual([onKeep.id]);
    expect(last("GET", "/rest/noteTargets").params.get("depth")).toBe("1");
    // The note on the gone company stays, linked to nothing; the soft-deleted note is gone.
    expect(await engine.get("notes", onGone.id)).toMatchObject({ company_id: null, person_id: null, deal_id: null });
    expect(await engine.get("notes", deadNote.id)).toBeNull();
    const all = await engine.list("notes", { limit: 50 });
    expect(idsOf(all).toSorted()).toEqual([onGone.id, onKeep.id].toSorted());
    expect(all.items.find((item) => item.id === onKeep.id)).toMatchObject({ company_id: keep.id });
    // A link to a soft-deleted record names no record.
    expect(await engine.create("notes", { body: "x", company_id: gone.id }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "company_id" });
    expect(await engine.create("people", { first_name: "Cy", company_id: gone.id }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "company_id" });
    // Removing the kept company takes its live note and leaves the soft-deleted one to Twenty.
    expect(await engine.remove("companies", keep.id)).toBe(true);
    expect(last("DELETE", "/rest/notes").params.get("filter")).toBe(`id[in]:["${onKeep.id}"]`);
  });

  test("a domain or email held only by soft-deleted records is free: no 409, as Twenty's partial unique index allows", async () => {
    const old = await engine.create("companies", { name: "Example Old", domain: "example.com" });
    const older = await engine.create("companies", { name: "Example Older", domain: "example.com" }).catch((caught: unknown) => caught);
    expect(older).toMatchObject({ status: 409, field: "domain" });
    softDelete("companies", old.id);
    // Three soft-deleted matches fill more than one page of the check, before any live one.
    for (let i = 0; i < 2; i += 1) softDelete("companies", (await engine.create("companies", { name: `Example ${i}`, domain: `example${i}.com` })).id);
    for (const row of store.get("companies")?.values() ?? []) if (row.deletedAt !== null) row.domainName = { primaryLinkUrl: "example.com" };
    const made = await engine.create("companies", { name: "Example New", domain: "example.com" });
    expect(made).toMatchObject({ domain: "example.com" });
    // A live holder behind the soft-deleted ones still counts, on a later page of the check.
    const again = await engine.create("companies", { name: "Example Again", domain: "example.com" }).catch((caught: unknown) => caught);
    expect(again).toMatchObject({ status: 409, field: "domain" });
    const ada = await engine.create("people", { first_name: "Ada", email: "ada@example.com" });
    softDelete("people", ada.id);
    expect(await engine.create("people", { first_name: "Ada", email: "ADA@example.com" })).toMatchObject({ email: "ada@example.com" });
    const bob = await engine.create("people", { first_name: "Bob" });
    expect(await engine.update("people", bob.id, { email: "ada@example.com" }).catch((caught: unknown) => caught)).toMatchObject({ status: 409, field: "email" });
  });
});

// The one-off on box 4 (08:44:35Z, Dec 20): Twenty logged the get 73 ms after the delete it had answered,
// and OMZ answered something other than 404 without a trace.
// These stand-ins answer a deleted record's reads as an engine in trouble may:
// the old row, or Twenty's own failure (a 400 it logs nowhere).
describe("TwentyEngine after its own delete", () => {
  for (const mode of ["stale", "fail"] as const) {
    test(`a deleted record is gone at once on every read while the engine's reads lag (${mode})`, async () => {
      const company = await engine.create("companies", { name: "Example Corp", domain: "example.com" });
      const deal = await engine.create("deals", { name: "Pilot", company_id: company.id });
      const note = await engine.create("notes", { body: "on the company", company_id: company.id });
      const kept = await engine.create("companies", { name: "Example Kept" });
      lagging = mode;
      expect(await engine.remove("deals", deal.id)).toBe(true);
      expect(await engine.remove("companies", company.id)).toBe(true);
      // The stand-in still lists the three and answers their gets with the old row or a failure.
      expect(ghosts.get("companies")?.has(company.id)).toBe(true);
      expect(ghosts.get("notes")?.has(note.id)).toBe(true);
      const asked = seen.length;
      expect(await engine.get("companies", company.id)).toBeNull();
      expect(await engine.get("deals", deal.id)).toBeNull();
      expect(await engine.get("notes", note.id)).toBeNull();
      expect(await engine.update("companies", company.id, { name: "X" })).toBeNull();
      expect(await engine.remove("companies", company.id)).toBe(false);
      // None of those asked the engine.
      expect(seen.slice(asked)).toEqual([]);
      expect(idsOf(await engine.list("companies", { limit: 50 }))).toEqual([kept.id]);
      expect(idsOf(await engine.list("companies", { limit: 50, q: "Example" }))).toEqual([kept.id]);
      expect(idsOf(await engine.list("deals", { limit: 50, company_id: company.id }))).toEqual([]);
      expect(idsOf(await engine.list("notes", { limit: 50, company_id: company.id }))).toEqual([]);
      expect(idsOf(await engine.list("notes", { limit: 50 }))).toEqual([]);
      // A link to it names no record; its domain is free again, as the engine's own index has it.
      expect(await engine.create("people", { first_name: "Ada", company_id: company.id }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "company_id" });
      expect(await engine.create("companies", { name: "Example Again", domain: "example.com" })).toMatchObject({ domain: "example.com" });
    });
  }

  test("an engine remembers its newest deletes, GONE_KEPT of them, and asks the engine about older ones", async () => {
    expect(GONE_KEPT).toBe(10_000);
    const small = new TwentyEngine({ baseUrl: engine.baseUrl, apiKey: KEY, http: new HttpClient({}), goneKept: 2 });
    const made = [];
    for (const name of ["One", "Two", "Three"]) made.push(await small.create("companies", { name }));
    lagging = "stale";
    for (const company of made) expect(await small.remove("companies", company.id)).toBe(true);
    // The oldest fell out and is asked again, so the lagging engine shows its old row; the two newest stay gone.
    expect(await small.get("companies", made[0]?.id ?? "")).toMatchObject({ name: "One" });
    expect(await small.get("companies", made[1]?.id ?? "")).toBeNull();
    expect(await small.get("companies", made[2]?.id ?? "")).toBeNull();
  });
});

describe("FakeCrmEngine", () => {
  test("creates, lists, pages, updates and removes", async () => {
    const fake = new FakeCrmEngine();
    const company = await fake.create("companies", { name: "Example Corp" });
    for (const name of ["One", "Two", "Three"]) await fake.create("deals", { name, company_id: company.id });
    const first = await fake.list("deals", { limit: 2 });
    expect(first.items.map((item) => (item as CrmDeal).name)).toEqual(["Three", "Two"]);
    expect(first.next_cursor).not.toBeNull();
    const second = await fake.list("deals", { limit: 2, cursor: first.next_cursor ?? "" });
    expect(second.items.map((item) => (item as CrmDeal).name)).toEqual(["One"]);
    expect(second.next_cursor).toBeNull();
    expect(await fake.remove("companies", company.id)).toBe(true);
    expect(await fake.get("companies", company.id)).toBeNull();
    expect(await fake.remove("companies", company.id)).toBe(false);
  });

  test("narrows people by company, and deals by company and point of contact", async () => {
    const fake = new FakeCrmEngine();
    const [a, b] = [await fake.create("companies", { name: "Example A" }), await fake.create("companies", { name: "Example B" })];
    const ada = await fake.create("people", { first_name: "Ada", company_id: a.id });
    await fake.create("people", { first_name: "Sam", company_id: b.id });
    await fake.create("deals", { name: "A1", company_id: a.id, person_id: ada.id });
    await fake.create("deals", { name: "A2", company_id: a.id });
    await fake.create("deals", { name: "B1", company_id: b.id });
    expect(names(await fake.list("people", { limit: 50, company_id: a.id }))).toEqual(["Ada"]);
    expect(names(await fake.list("deals", { limit: 50, company_id: a.id }))).toEqual(["A2", "A1"]);
    expect(names(await fake.list("deals", { limit: 50, person_id: ada.id }))).toEqual(["A1"]);
    expect(names(await fake.list("companies", { limit: 50, company_id: a.id }))).toHaveLength(2);
    expect(await fake.list("deals", { limit: 50, company_id: "nope" }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "company_id" });
  });

  test("keeps an owner on companies and deals, narrows by it, and clears it with null", async () => {
    const fake = new FakeCrmEngine();
    const ADA = "0193f1a2-0000-7000-8000-00000000ada0";
    const BEA = "0193f1a2-0000-7000-8000-00000000bea0";
    const a = (await fake.create("companies", { name: "Example A", owner_id: ADA })) as CrmCompany;
    const b = (await fake.create("companies", { name: "Example B" })) as CrmCompany;
    expect([a.owner_id, b.owner_id]).toEqual([ADA, null]);
    await fake.create("deals", { name: "D1", owner_id: BEA });
    await fake.create("deals", { name: "D2", owner_id: ADA });
    expect(names(await fake.list("companies", { limit: 50, owner_id: ADA }))).toEqual(["Example A"]);
    expect(names(await fake.list("deals", { limit: 50, owner_id: ADA }))).toEqual(["D2"]);
    expect(names(await fake.list("people", { limit: 50, owner_id: ADA }))).toEqual([]);
    expect(await fake.update("companies", a.id, { owner_id: null })).toMatchObject({ owner_id: null, name: "Example A" });
    expect(names(await fake.list("companies", { limit: 50, owner_id: ADA }))).toEqual([]);
    expect(await fake.list("deals", { limit: 50, owner_id: "nope" }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "owner_id" });
    expect(await fake.create("deals", { name: "X", owner_id: "nope" }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "owner_id" });
    const person = await fake.create("people", { first_name: "Ada", owner_id: ADA });
    expect(Object.keys(person)).not.toContain("owner_id");
  });
});

/** The names on a page: a company's or deal's name, a person's first name. */
const names = (page: { items: unknown[] }) => page.items.map((item) => (item as { name?: string; first_name?: string }).name ?? (item as { first_name: string }).first_name);

/** A clock that moves one millisecond per reading. */
function clock(): () => Date {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 11, 20, 6, 0, 0, (tick += 1)));
}

describe("FakeCrmEngine semantics", () => {
  test("checks and normalises input as the Twenty engine does", async () => {
    const fake = new FakeCrmEngine();
    expect(await fake.create("companies", {}).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "name" });
    expect(await fake.create("people", { first_name: "  " }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "first_name" });
    expect(await fake.create("deals", { name: "X", stage: "won" }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "stage" });
    expect(await fake.create("deals", { name: "X", close_date: "2027-02-30" }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "close_date" });
    expect(await fake.create("deals", { name: "X", amount: "12" }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "amount" });
    expect(await fake.create("deals", { name: "X", company_id: "nope" }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "company_id" });
    expect(await fake.create("people", { first_name: "Ada", email: "not-an-email" }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "email" });
    expect(await fake.create("people", { first_name: "Ada", phone: "555 0100" }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "phone" });
    const company = (await fake.create("companies", { name: " Example Corp ", domain: "HTTPS://www.Example.COM/x", id: "ignored" })) as CrmCompany;
    expect(company).toMatchObject({ name: "Example Corp", domain: "example.com" });
    expect(company.id).not.toBe("ignored");
    const person = (await fake.create("people", { first_name: "Ada", email: " Ada@Example.com ", phone: "+44 20 7946 0000", job_title: " " })) as CrmPerson;
    expect(person).toMatchObject({ first_name: "Ada", last_name: "", email: "ada@example.com", phone: "+442079460000", job_title: null, company_id: null });
    const deal = (await fake.create("deals", { name: "Pilot" })) as CrmDeal;
    expect(deal).toMatchObject({ stage: "new", amount: null, currency: "USD", close_date: null, company_id: null, person_id: null, owner_id: null });
  });

  test("keeps domains and emails unique, links real records and stamps RFC 3339 times", async () => {
    const fake = new FakeCrmEngine({ now: clock() });
    const company = (await fake.create("companies", { name: "Example Corp", domain: "example.com" })) as CrmCompany;
    expect(await fake.create("companies", { name: "Other", domain: "www.example.com" }).catch((caught: unknown) => caught)).toMatchObject({ status: 409, field: "domain" });
    expect(await fake.update("companies", company.id, { domain: "example.com" })).toMatchObject({ domain: "example.com" });
    expect(await fake.create("people", { first_name: "Ada", company_id: "00000000-0000-4000-8000-000000000999" }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "company_id" });
    expect(company.created_at).toBe("2026-12-20T06:00:00.001Z");
    expect(company.created_at).toBe(company.updated_at);
    const changed = (await fake.update("companies", company.id, { name: "Example Corp 2", domain: null })) as CrmCompany;
    expect(changed).toMatchObject({ name: "Example Corp 2", domain: null, created_at: company.created_at });
    expect(changed.updated_at > company.updated_at).toBe(true);
    expect(await fake.update("companies", "00000000-0000-4000-8000-000000000999", { name: "X" })).toBeNull();
    expect(await fake.get("companies", "00000000-0000-4000-8000-000000000999")).toBeNull();
  });

  test("searches, filters by stage and note target, and pages newest first", async () => {
    const fake = new FakeCrmEngine({ now: clock() });
    const company = await fake.create("companies", { name: "Example Corp" });
    await fake.create("companies", { name: "Sample Inc" });
    const ada = await fake.create("people", { first_name: "Ada", last_name: "Example", email: "ada@example.com" });
    await fake.create("people", { first_name: "Bob", email: "bob@example.org" });
    const deal = await fake.create("deals", { name: "Pilot", stage: "proposal" });
    await fake.create("deals", { name: "Renewal" });
    const onCompany = await fake.create("notes", { title: "Call", body: "x", company_id: company.id });
    const onPerson = await fake.create("notes", { title: "Lunch", body: "y", person_id: ada.id });
    await fake.create("notes", { body: "z", deal_id: deal.id });
    expect((await fake.list("companies", { limit: 10, q: "sample" })).items.map((item) => (item as CrmCompany).name)).toEqual(["Sample Inc"]);
    expect((await fake.list("people", { limit: 10, q: "EXAMPLE.org" })).items.map((item) => (item as CrmPerson).first_name)).toEqual(["Bob"]);
    expect((await fake.list("people", { limit: 10, q: "example" })).items.map((item) => (item as CrmPerson).first_name)).toEqual(["Bob", "Ada"]);
    expect((await fake.list("deals", { limit: 10, stage: "proposal" })).items.map((item) => item.id)).toEqual([deal.id]);
    expect(await fake.list("deals", { limit: 10, stage: "won" }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "stage" });
    expect((await fake.list("notes", { limit: 10, company_id: company.id })).items.map((item) => item.id)).toEqual([onCompany.id]);
    expect((await fake.list("notes", { limit: 10, person_id: ada.id })).items.map((item) => item.id)).toEqual([onPerson.id]);
    expect((await fake.list("notes", { limit: 10, q: "lun" })).items.map((item) => item.id)).toEqual([onPerson.id]);
    expect((await fake.list("notes", { limit: 10, company_id: company.id, person_id: ada.id })).items).toEqual([]);
    expect(await fake.list("notes", { limit: 10, deal_id: "nope" }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "deal_id" });
    const pages: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await fake.list("notes", { limit: 1, cursor });
      pages.push(...page.items.map((item) => item.id));
      if (page.next_cursor === null) break;
      cursor = page.next_cursor;
    }
    expect(pages).toHaveLength(3);
    expect(pages[1]).toBe(onPerson.id);
    expect(await fake.list("notes", { limit: 1, cursor: "garbage" }).catch((caught: unknown) => caught)).toMatchObject({ status: 400, field: "cursor" });
  });

  test("a note keeps exactly one target; removing a record clears links and drops its notes", async () => {
    const fake = new FakeCrmEngine();
    const company = await fake.create("companies", { name: "Example Corp" });
    const person = await fake.create("people", { first_name: "Ada", company_id: company.id });
    const deal = await fake.create("deals", { name: "Pilot", company_id: company.id, person_id: person.id });
    expect(await fake.create("notes", { body: "x" }).catch((caught: unknown) => caught)).toMatchObject({ status: 400 });
    expect(await fake.create("notes", { body: "x", company_id: company.id, person_id: person.id }).catch((caught: unknown) => caught)).toMatchObject({ status: 400 });
    const note = await fake.create("notes", { body: "x", company_id: company.id });
    expect(await fake.update("notes", note.id, { person_id: person.id })).toMatchObject({ company_id: null, person_id: person.id, deal_id: null });
    expect(await fake.update("notes", note.id, { person_id: null }).catch((caught: unknown) => caught)).toMatchObject({ status: 400 });
    const kept = await fake.create("notes", { body: "y", deal_id: deal.id });
    expect(await fake.remove("people", person.id)).toBe(true);
    expect(await fake.get("notes", note.id)).toBeNull();
    expect(await fake.get("deals", deal.id)).toMatchObject({ person_id: null, company_id: company.id });
    expect(await fake.remove("companies", company.id)).toBe(true);
    expect(await fake.get("deals", deal.id)).toMatchObject({ company_id: null });
    expect(await fake.get("notes", kept.id)).toMatchObject({ deal_id: deal.id });
  });

  test("answers as an unreachable engine when told to, and records its calls", async () => {
    const fake = new FakeCrmEngine();
    fake.unreachable = true;
    const error = await fake.list("companies", { limit: 1 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CrmEngineError);
    expect(error).toMatchObject({ status: 0 });
    expect(fake.calls).toEqual(["list companies"]);
  });
});
