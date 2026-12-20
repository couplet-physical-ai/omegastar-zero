/**
 * The OpenAPI document of the CRM module, generated from zod: the request bodies are the `schemas.ts` schemas
 * that validate them, so the document cannot drift from the code. Every operation here is a route in `routes.ts`
 * or `admin.ts` with the same method and path; the test checks that the two stay in step.
 * Descriptions are written for agents: they become MCP tool and CLI command descriptions.
 */

import { z } from "zod";

import { moduleOpenApi, OpenApiRegistry, type OpenApi, u16 } from "../../core/index.ts";
import type { CrmKind } from "./engine.ts";
import {
  Company,
  CompanyPatch,
  DEAL_STAGES,
  Deal,
  DealPatch,
  NewCompany,
  NewDeal,
  NewNote,
  NewPerson,
  Note,
  NotePatch,
  Person,
  PersonPatch,
  PURGE_CONFIRM,
  PurgeBody,
  Status,
} from "./schemas.ts";

const registry = new OpenApiRegistry();

const json = <S extends z.ZodType>(schema: S) => ({ content: { "application/json": { schema } } });
const tags = ["CRM"];
const unavailable = { description: "crm_unavailable: the CRM engine is not installed or does not answer" };
const busy = { description: "crm_busy: another change of the engine runs; try again once crm.status settles" };
const StatusSchema = registry.register("CrmStatus", Status);

interface Kind {
  kind: CrmKind;
  one: string;
  many: string;
  schema: z.ZodType;
  create: z.ZodType;
  patch: z.ZodType;
  list: string;
  made: string;
  changed: string;
  gone: string;
  filters: Record<string, z.ZodType>;
}

const page = (name: string, item: z.ZodType) =>
  registry.register(
    name,
    z.object({
      items: z.array(item),
      next_cursor: z.string().nullable().describe("Pass it as `cursor` for the next page; null on the last one."),
    }),
  );

const KINDS: Kind[] = [
  {
    kind: "companies",
    one: "company",
    many: "companies",
    schema: registry.register("CrmCompany", Company),
    create: NewCompany,
    patch: CompanyPatch,
    list: "Lists companies. q matches part of the name; owner_id keeps the companies one OMZ person owns.",
    made: "Adds a company. Only name is required; domain is the web domain, such as example.com. owner_id is the OMZ person who owns it, a person id from people.list (400 invalid_field when it names nobody).",
    changed: "Changes the fields you send; the rest stay. owner_id hands the company to another OMZ person. null clears domain and owner_id.",
    gone: "Deletes a company for good, with the notes on it. Its people and deals stay and lose the link.",
    filters: {
      owner_id: z.uuid().nullish().describe("Only the companies this OMZ person owns (a person id from people.list)."),
    },
  },
  {
    kind: "people",
    one: "person",
    many: "people",
    schema: registry.register("CrmPerson", Person),
    create: NewPerson,
    patch: PersonPatch,
    list: "Lists contact people. q matches part of the first name, last name or email; company_id keeps the people of one company.",
    made: "Adds a contact person. Only first_name is required; company_id links the person to a company from crm.companies.list.",
    changed: "Changes the fields you send; the rest stay. null clears last_name, email, phone, job_title and company_id.",
    gone: "Deletes a contact person for good, with the notes on them. Their deals stay and lose the point of contact.",
    filters: {
      company_id: z.uuid().nullish().describe("Only the people at this company."),
    },
  },
  {
    kind: "deals",
    one: "deal",
    many: "deals",
    schema: registry.register("CrmDeal", Deal),
    create: NewDeal,
    patch: DealPatch,
    list: "Lists deals. q matches part of the name; stage keeps one stage of the pipeline (new, screening, meeting, proposal, customer); company_id and person_id keep the deals of one company or one point of contact; owner_id keeps the deals one OMZ person owns.",
    made: "Adds a deal. Only name is required: stage defaults to new and currency to USD. amount is in major units, such as 1200.5; close_date is YYYY-MM-DD. person_id is the point of contact. owner_id is the OMZ person who owns the deal, a person id from people.list (400 invalid_field when it names nobody).",
    changed: "Changes the fields you send; the rest stay. Move a deal along the pipeline by sending stage; hand it to another OMZ person by sending owner_id. null clears amount, currency, close_date, company_id, person_id and owner_id.",
    gone: "Deletes a deal for good, with the notes on it.",
    filters: {
      stage: z.enum(DEAL_STAGES).nullish().describe("Only deals at this stage."),
      company_id: z.uuid().nullish().describe("Only the deals of this company."),
      person_id: z.uuid().nullish().describe("Only the deals with this point of contact."),
      owner_id: z.uuid().nullish().describe("Only the deals this OMZ person owns (a person id from people.list)."),
    },
  },
  {
    kind: "notes",
    one: "note",
    many: "notes",
    schema: registry.register("CrmNote", Note),
    create: NewNote,
    patch: NotePatch,
    list: "Lists notes. q matches part of the title; company_id, person_id or deal_id keeps the notes of one record.",
    made: "Adds a plain text note to exactly one company, person or deal: send body and one of company_id, person_id or deal_id (400 one_target otherwise). title is optional.",
    changed: "Changes the title or body you send; the rest stay. A note stays on the record it was written on.",
    gone: "Deletes a note for good.",
    filters: {
      company_id: z.uuid().nullish().describe("Only the notes on this company."),
      person_id: z.uuid().nullish().describe("Only the notes on this person."),
      deal_id: z.uuid().nullish().describe("Only the notes on this deal."),
    },
  },
];

registry.registerPath({
  method: "get", path: "/api/v1/crm/status", tags, operationId: "crm.status",
  summary: "Get the CRM engine's state",
  description: "Returns the state of the CRM engine: ready when it answers, installing while an admin's install runs, off when it is not installed or turned off, unreachable when it is installed but does not answer. The other CRM operations answer 503 crm_unavailable unless the state is ready. Whether the engine answers is checked at most every few seconds; installed, removed and off show at once.",
  responses: { "200": { description: "The engine's state", ...json(StatusSchema) } },
});

for (const k of KINDS) {
  const base = `/api/v1/crm/${k.kind}`;
  const idParam = z.object({ id: z.uuid().describe(`The ${k.one} id.`) });
  const notFound = { description: `not_found: no ${k.one} has this id` };
  const Page = page(`Crm${k.one.charAt(0).toUpperCase()}${k.one.slice(1)}Page`, k.schema);
  registry.registerPath({
    method: "get", path: base, tags, operationId: `crm.${k.kind}.list`,
    summary: `List ${k.many}`,
    description: k.list,
    request: {
      query: z.object({
        q: z.string().nullish().describe("Search text."),
        ...k.filters,
        limit: u16().nullish().describe("Page size, 1 to 200; 50 by default."),
        cursor: z.string().nullish().describe("The next_cursor of the previous page."),
      }),
    },
    responses: { "200": { description: `A page of ${k.many}`, ...json(Page) }, "503": unavailable },
  });
  registry.registerPath({
    method: "post", path: base, tags, operationId: `crm.${k.kind}.create`,
    summary: `Add a ${k.one}`,
    description: k.made,
    request: { body: { ...json(k.create), required: true } },
    responses: {
      "201": { description: `The new ${k.one}`, ...json(k.schema) },
      "400": { description: "required, invalid_currency, invalid_date, invalid_field or one_target on the named field" },
      "503": unavailable,
    },
  });
  registry.registerPath({
    method: "get", path: `${base}/{id}`, tags, operationId: `crm.${k.kind}.get`,
    summary: `Get one ${k.one}`,
    description: `Returns one ${k.one}.`,
    request: { params: idParam },
    responses: { "200": { description: `The ${k.one}`, ...json(k.schema) }, "404": notFound, "503": unavailable },
  });
  registry.registerPath({
    method: "patch", path: `${base}/{id}`, tags, operationId: `crm.${k.kind}.update`,
    summary: `Change a ${k.one}`,
    description: k.changed,
    request: { params: idParam, body: { ...json(k.patch), required: true } },
    responses: {
      "200": { description: `The ${k.one} after the change`, ...json(k.schema) },
      "400": { description: "required, invalid_currency, invalid_date or invalid_field on the named field" },
      "404": notFound,
      "503": unavailable,
    },
  });
  registry.registerPath({
    method: "delete", path: `${base}/{id}`, tags, operationId: `crm.${k.kind}.delete`,
    summary: `Delete a ${k.one}`,
    description: k.gone,
    request: { params: idParam },
    responses: { "204": { description: "Deleted" }, "404": notFound, "503": unavailable },
  });
}

registry.registerPath({
  method: "post", path: "/api/v1/crm/admin/install", tags, operationId: "crm.admin_install",
  summary: "Install the CRM engine (admin)",
  description: "Admin only. Pulls the CRM engine's images and starts it on this server's cluster. Answers at once with the state, installing while it runs; crm.status shows when it is ready. Running it again on an installed engine changes nothing. After a failed install the server tries again by itself after 1, 2 and 5 minutes, then every 10 minutes; running this tries again at once. While a remove or a purge runs it starts nothing and answers the state.",
  responses: { "200": { description: "The engine's state", ...json(StatusSchema) }, "503": unavailable },
});
registry.registerPath({
  method: "post", path: "/api/v1/crm/admin/remove", tags, operationId: "crm.admin_remove",
  summary: "Remove the CRM engine (admin)",
  description: "Admin only. Stops the CRM engine and removes its pods. Companies, people, deals and notes stay on disk and come back with crm.admin_install. crm.admin_purge deletes them.",
  responses: { "200": { description: "The engine's state", ...json(StatusSchema) }, "409": busy, "503": unavailable },
});
registry.registerPath({
  method: "post", path: "/api/v1/crm/admin/purge", tags, operationId: "crm.admin_purge",
  summary: "Delete the CRM and every record for good (admin)",
  description: `Admin only. Removes the CRM engine and deletes everything it kept: every company, person, deal and note, its database, its files and its keys. The state reads off; a new crm.admin_install starts empty. Send {"confirm": "${PURGE_CONFIRM}"}.`,
  request: { body: { ...json(registry.register("CrmPurgeBody", PurgeBody)), required: true } },
  responses: {
    "200": { description: "The engine's state", ...json(StatusSchema) },
    "400": { description: `crm_confirm: confirm is not ${PURGE_CONFIRM}` },
    "409": { description: "crm_busy: another change of the engine runs; engine_database_foreign: a database of the engine's name belongs to another role and stays" },
    "503": unavailable,
  },
  "x-omz-destructive": true,
});

export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "crm",
    description: "CRM module",
    version: "0.1.0",
    tags: [{ name: "CRM", description: "Companies, people, deals and notes" }],
  });
}
