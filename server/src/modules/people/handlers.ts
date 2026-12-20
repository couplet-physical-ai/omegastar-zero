//! People's HTTP layer for every `/api/v1/people` route. Static segments win in routing.
//! A path with no handler for the method answers 405 with `Allow`. The layer preserves extractor order,
//! permission checks, audit entries and status codes.

import type { Context, Handler } from "hono";
import { Hono } from "hono";

import {
  type Actor,
  type AppState,
  actorOf,
  audit,
  bodyLimit,
  jsonBody,
  ListQuery,
  logger,
  Multipart,
  MultipartError,
  OmzError,
  type OmzEnv,
  onError,
  parseUuid,
  pathParam,
  pathTuple,
  pathUuid,
  pathUuids,
  queryParams,
} from "../../core/index.ts";
import * as chat from "../chat/index.ts";
import { forgetUser, Keycloak } from "../identity/index.ts";
import * as emails from "./emails.ts";
import * as groups from "./groups.ts";
import * as invites from "./invites.ts";
import {
  AcceptInviteSchema,
  type CreatePerson,
  CreatePersonSchema,
  DepartmentWriteSchema,
  EmailWriteSchema,
  GroupMetadataUpdateSchema,
  groupPageAll,
  type InviteOptions,
  InviteOptionsSchema,
  InviteTokenSchema,
  ListParamsSchema,
  type ListParams,
  type Person,
  type PersonEmails,
  personEmailsOf,
  serializeCreatedPerson,
  serializeGroupPage,
  serializeGroupSummary,
  serializeInviteView,
  serializeIssuedInvite,
  serializeOrgChart,
  serializePerson,
  serializePersonEmails,
  serializePersonPage,
  serializePhotoMetadata,
  serializeTeamMembers,
  TeamWriteSchema,
  type UpdatePerson,
  UpdatePersonSchema,
} from "./model.ts";
import { buildOrgChart } from "./org.ts";
import { etag, initialsSvg, MAX_PHOTO_BYTES, validatePhoto } from "./photo.ts";
import { createPerson, deactivatePerson, deletePerson } from "./service.ts";
import * as store from "./store.ts";
import { GroupTable } from "./store.ts";
import { createRequest, onlySelfFields, validateGroupName, validateUpdate } from "./validation.ts";

const PERSON_PATH = "/api/v1/people";
/// The identity user attribute `/api/me` reads to give the person a `photo_url`.
const PHOTO_ATTRIBUTE = "photo_version";

const log = logger("omz_people::handlers");

type Ctx = Context<OmzEnv>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/// One axum `.route(path, method_router)`: the handlers for each method in chain order. The server's router
/// matches paths as matchit did and answers a known path with another method 405 with axum's `Allow`.
function route(app: Hono<OmzEnv>, path: string, methods: Partial<Record<Method, Handler<OmzEnv>>>): void {
  for (const [method, handler] of Object.entries(methods) as [Method, Handler<OmzEnv>][]) {
    app.on(method, path, handler);
  }
}

/// `/api/v1/people/{id}` in Hono's syntax.
const p = (rest: string): string => `${PERSON_PATH}${rest}`;

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  // A module router on its own answers like axum's: errors as JSON, no route as an empty 404.
  app.onError(onError);
  app.notFound((c) => c.body(null, 404));
  // `DefaultBodyLimit::max(photo::MAX_PHOTO_BYTES)` on the photo route.
  app.use(p("/:id/photo"), bodyLimit(MAX_PHOTO_BYTES));

  route(app, PERSON_PATH, { GET: listPeople(state), POST: create(state) });
  route(app, p("/org-chart"), { GET: orgChart(state) });
  route(app, p("/departments"), { GET: departments(state), POST: createDepartment(state) });
  route(app, p("/departments/:id"), { PATCH: updateDepartment(state), DELETE: deleteDepartment(state) });
  route(app, p("/teams"), { GET: teams(state), POST: createTeam(state) });
  route(app, p("/teams/:team_id"), { PATCH: updateTeam(state), DELETE: deleteTeam(state) });
  route(app, p("/teams/:team_id/members"), { GET: teamMembers(state) });
  route(app, p("/teams/:team_id/members/:person_id"), {
    PUT: addTeamMember(state),
    DELETE: removeTeamMember(state),
  });
  route(app, p("/invites/open"), { POST: inviteOpen(state) });
  route(app, p("/invites/accept"), { POST: inviteAccept(state) });
  route(app, p("/:id"), { GET: getPerson(state), PATCH: updatePerson(state), DELETE: removePerson(state) });
  route(app, p("/:id/deactivate"), { POST: deactivate(state) });
  route(app, p("/:id/invite"), { POST: invite(state), DELETE: inviteRevoke(state) });
  route(app, p("/:id/emails"), { GET: emailsList(state), POST: emailAdd(state) });
  route(app, p("/:id/emails/:email"), { DELETE: emailRemove(state) });
  route(app, p("/:id/emails/:email/primary"), { POST: emailPrimary(state) });
  route(app, p("/:id/photo"), { GET: getPhoto(state), POST: uploadPhoto(state), DELETE: deletePhoto(state) });
  route(app, p("/:id/reports"), { GET: directReports(state) });
  return app;
}

/// `ListParams::page_query`.
export function pageQuery(params: ListParams): ListQuery {
  return new ListQuery({ limit: params.limit, cursor: params.cursor });
}

/// `people.list`: `GET /api/v1/people`.
export function listPeople(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const params = queryParams(c, ListParamsSchema);
    actor.require("people:read");
    const memberIds =
      params.team_id === undefined ? undefined : await groups.memberIds(state, GroupTable.Team, params.team_id);
    const trimmed = params.q === undefined ? undefined : params.q.trim();
    const search = trimmed === undefined || trimmed === "" ? undefined : trimmed;
    const filters: store.ListFilters = {
      search,
      departmentId: params.department_id,
      managerId: params.manager_id,
      active: params.active,
      memberIds,
    };
    const page = await store.list(state.db().sql, pageQuery(params), filters);
    const items = [...page.items];
    await complete(state, items, "keep");
    return c.json(serializePersonPage({ items, next_cursor: page.next_cursor ?? null }));
  };
}

/// `people.get`: `GET /api/v1/people/{id}`.
export function getPerson(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const id = pathUuid(c, "id");
    actor.require("people:read");
    const person = await store.findPerson(state.db().sql, id);
    await syncPersonTeamIds(state, person);
    return c.json(serializePerson(person));
  };
}

/// `people.create`: `POST /api/v1/people`.
export function create(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const headers = c.req.raw.headers;
    const request = await jsonBody(c, CreatePersonSchema);
    actor.require("people:write");
    const options = inviteOptions(request);
    if (options !== undefined) {
      invites.days(options);
    }
    const created = createRequest(request);
    const reference = await createPerson(state, created);
    await auditWrite(state, actor, "people.create", `person:${reference.id}`, { email: reference.email });
    const inviteLink =
      options === undefined ? null : await invites.issue(state, actor, headers, reference.id, options);
    const person = await store.findPerson(state.db().sql, reference.id);
    await syncPersonTeamIds(state, person);
    return c.json(serializeCreatedPerson({ person, invite_link: inviteLink }), 201);
  };
}

/// The invite to make: people added without a password are invited.
export function inviteOptions(request: CreatePerson): InviteOptions | undefined {
  const password = request.password ?? undefined;
  const options = request.invite ?? undefined;
  if (password !== undefined && options !== undefined) {
    throw OmzError.badRequest("password_or_invite", "give a password or invite options, not both");
  }
  if (password !== undefined) return undefined;
  return options ?? {};
}

/// `people.update`: `PATCH /api/v1/people/{id}`.
export function updatePerson(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const id = pathUuid(c, "id");
    const update = await jsonBody(c, UpdatePersonSchema);
    authorizePersonUpdate(actor, id, update);
    validateUpdate(update);
    const current = await store.find(state.db().sql, id);
    if (current === undefined) throw OmzError.notFound("person");
    await validateManager(state, id, update.manager_id);
    if (update.name !== undefined && update.name !== null) {
      await updateKeycloakName(state, id, update.name);
    }
    if (update.department_id !== undefined && update.department_id !== null) {
      await groups.knownDepartment(state, update.department_id);
    }
    if (update.department_id !== undefined) {
      await groups.changeDepartment(
        state,
        id,
        current.department_id ?? undefined,
        update.department_id ?? undefined,
      );
    }
    await commitPersonUpdate(state, actor, id, update);
    const person = await store.findPerson(state.db().sql, id);
    await syncPersonTeamIds(state, person);
    return c.json(serializePerson(person));
  };
}

async function syncPersonTeamIds(state: AppState, person: Person): Promise<void> {
  await complete(state, [person]);
}

/// Fills what a profile row lacks: teams from Keycloak, secondary emails and the waiting invite.
/// The three run at once; a failure is the first one in this order, as when they ran one after another.
/// Lists pass `keep`, so one person whose identity user is gone does not fail the whole answer.
async function complete(state: AppState, people: Person[], missing: groups.MissingUser = "fail"): Promise<void> {
  const pool = state.db().sql;
  const fills = await Promise.allSettled([
    groups.syncTeamIds(state, people, missing),
    emails.fill(pool, people),
    invites.fill(pool, people),
  ]);
  for (const fill of fills) {
    if (fill.status === "rejected") throw fill.reason;
  }
}

export function authorizePersonUpdate(actor: Actor, id: string, update: UpdatePerson): void {
  if (actor.can("people:write") || (isPerson(actor, id) && onlySelfFields(update))) return;
  actor.require("people:write");
}

export function authorizeSelfOrWrite(actor: Actor, id: string): void {
  if (actor.can("people:write") || isPerson(actor, id)) return;
  actor.require("people:write");
}

/// `actor.person() == Some(id)`: ids compare as `Uuid` values, whatever their letter case.
function isPerson(actor: Actor, id: string): boolean {
  const person = actor.person();
  return person !== undefined && person.toLowerCase() === id.toLowerCase();
}

/// PATCH distinguishes an omitted manager id (`undefined`) from an explicit `null`.
async function validateManager(
  state: AppState,
  personId: string,
  managerId: string | null | undefined,
): Promise<void> {
  if (managerId !== undefined && managerId !== null) {
    if (managerId === personId) {
      throw OmzError.field("self_manager", "manager_id", "A person cannot manage themselves");
    }
    await groups.activeManager(state, managerId);
  }
}

async function updateKeycloakName(state: AppState, id: string, name: string): Promise<void> {
  const [firstName, lastName] = splitName(name);
  const kc = await Keycloak.new(state);
  await kc.updateUser(id, { email: undefined, firstName, lastName, attributes: undefined });
  forgetUser(id);
}

async function commitPersonUpdate(state: AppState, actor: Actor, id: string, update: UpdatePerson): Promise<void> {
  await state.db().sql.begin(async (tx) => {
    await store.update(tx, id, update);
    await audit.record(tx, actor, "people.update", `person:${id}`, { fields: updateFields(update) });
  });
}

/// `people.deactivate`: `POST /api/v1/people/{id}/deactivate`.
export function deactivate(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const id = pathUuid(c, "id");
    actor.require("people:admin");
    await deactivatePerson(state, id);
    await auditWrite(state, actor, "people.deactivate", `person:${id}`, null);
    return c.body(null, 204);
  };
}

/// `people.delete`: `DELETE /api/v1/people/{id}` (an id or one of the person's emails).
export function removePerson(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const raw = pathParam(c, "id");
    actor.require("people:admin");
    const id = await resolvePerson(state, raw);
    const asked = c.req.query("receiver")?.trim();
    let receiver: string | undefined;
    if (asked !== undefined && asked !== "") {
      try {
        receiver = await resolvePerson(state, asked);
      } catch {
        throw OmzError.field("drive_receiver_invalid", "receiver", "No person has this id or email.");
      }
    }
    await deletePerson(state, actor, id, receiver);
    return c.body(null, 204);
  };
}

/// `people.photo_upload`: `POST /api/v1/people/{id}/photo`, a multipart form with one `file` field.
export function uploadPhoto(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const id = pathUuid(c, "id");
    const form = Multipart.from(c);
    authorizeSelfOrWrite(actor, id);
    const [contentType, bytes] = await readPhoto(form);
    validatePhoto(contentType, bytes);
    const version = await storePhoto(state, actor, id, bytes, contentType);
    await syncPhotoAttribute(state, id, version);
    try {
      await chat.setAvatar(state, id, bytes, contentType);
    } catch (error) {
      log.warn("chat avatar update failed", { person_id: id, error });
    }
    return c.json(serializePhotoMetadata({ id, content_type: contentType, version }));
  };
}

/// `people.photo_delete`: `DELETE /api/v1/people/{id}/photo`.
export function deletePhoto(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const id = pathUuid(c, "id");
    authorizeSelfOrWrite(actor, id);
    await state.db().sql.begin(async (tx) => {
      const version = await store.clearPhoto(tx, id);
      await audit.record(tx, actor, "people.photo_delete", `person:${id}`, { version });
    });
    await syncPhotoAttribute(state, id, undefined);
    return c.body(null, 204);
  };
}

async function storePhoto(
  state: AppState,
  actor: Actor,
  id: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<number> {
  return state.db().sql.begin(async (tx) => {
    const version = await store.setPhoto(tx, id, bytes, contentType);
    await audit.record(tx, actor, "people.photo_upload", `person:${id}`, {
      bytes: bytes.length,
      content_type: contentType,
      version,
    });
    return version;
  });
}

/// `/api/me` gives a `photo_url` only while this identity attribute exists, so it follows the stored photo.
async function syncPhotoAttribute(state: AppState, id: string, version: number | undefined): Promise<void> {
  const values = version === undefined ? [] : [String(version)];
  const kc = await Keycloak.new(state);
  await kc.updateUser(id, { attributes: { [PHOTO_ATTRIBUTE]: values } });
  forgetUser(id);
}

/// `people.photo_get`: `GET /api/v1/people/{id}/photo`, the stored photo or generated initials.
export function getPhoto(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const id = pathUuid(c, "id");
    actor.require("people:read");
    const photo = await store.photo(state.db().sql, id);
    let bytes: Uint8Array;
    let contentType: string;
    if (photo.bytes !== null && photo.content_type !== null) {
      bytes = photo.bytes;
      contentType = photo.content_type;
    } else {
      bytes = initialsSvg(photo.name);
      contentType = "image/svg+xml";
    }
    return photoResponse(id, photo.version, bytes, contentType, c.req.raw.headers);
  };
}

/// `people.direct_reports`: `GET /api/v1/people/{id}/reports`.
export function directReports(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const id = pathUuid(c, "id");
    actor.require("people:read");
    await store.findPerson(state.db().sql, id);
    const people = await store.reports(state.db().sql, id);
    await complete(state, people, "keep");
    return c.json(serializePersonPage({ items: people, next_cursor: null }));
  };
}

/// `people.org_chart`: `GET /api/v1/people/org-chart`.
export function orgChart(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    actorOf(c).require("people:read");
    const people = await store.all(state.db().sql);
    await complete(state, people, "keep");
    return c.json(serializeOrgChart({ items: buildOrgChart(people), next_cursor: null }));
  };
}

/// `people.departments_list`: `GET /api/v1/people/departments`.
export function departments(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    actorOf(c).require("people:read");
    return c.json(serializeGroupPage(groupPageAll(await groups.groups(state, GroupTable.Department))));
  };
}

/// `people.departments_create`: `POST /api/v1/people/departments`.
export function createDepartment(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const request = await jsonBody(c, DepartmentWriteSchema);
    actor.require("people:write");
    validateGroupName("name", request.name);
    if (request.description !== undefined && request.description !== null) {
      validateDescription(request.description);
    }
    const summary = await groups.create(
      state,
      GroupTable.Department,
      request.name.trim(),
      request.description ?? undefined,
      request.lead_id ?? undefined,
    );
    await auditWrite(state, actor, "people.department_create", `department:${summary.id}`, {
      name: summary.name,
    });
    return c.json(serializeGroupSummary(summary), 201);
  };
}

/// `people.departments_update`: `PATCH /api/v1/people/departments/{id}`.
export function updateDepartment(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const id = pathUuid(c, "id");
    const request = await jsonBody(c, GroupMetadataUpdateSchema);
    actor.require("people:write");
    validateDescription(request.description);
    const summary = await groups.update(
      state,
      GroupTable.Department,
      id,
      request.description,
      request.lead_id ?? undefined,
    );
    await auditWrite(state, actor, "people.department_update", `department:${id}`, {
      description: summary.description ?? null,
      lead_id: summary.lead_id ?? null,
    });
    return c.json(serializeGroupSummary(summary));
  };
}

/// `people.departments_delete`: `DELETE /api/v1/people/departments/{id}`.
export function deleteDepartment(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const id = pathUuid(c, "id");
    actor.require("people:admin");
    await groups.delete(state, GroupTable.Department, id);
    await auditWrite(state, actor, "people.department_delete", `department:${id}`, null);
    return c.body(null, 204);
  };
}

/// `people.teams_list`: `GET /api/v1/people/teams`.
export function teams(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    actorOf(c).require("people:read");
    return c.json(serializeGroupPage(groupPageAll(await groups.groups(state, GroupTable.Team))));
  };
}

/// `people.teams_create`: `POST /api/v1/people/teams`.
export function createTeam(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const request = await jsonBody(c, TeamWriteSchema);
    actor.require("people:write");
    validateGroupName("name", request.name);
    if (request.description !== undefined && request.description !== null) {
      validateDescription(request.description);
    }
    const summary = await groups.create(
      state,
      GroupTable.Team,
      request.name.trim(),
      request.description ?? undefined,
      request.lead_id ?? undefined,
    );
    await auditWrite(state, actor, "people.team_create", `team:${summary.id}`, { name: summary.name });
    return c.json(serializeGroupSummary(summary), 201);
  };
}

/// `people.teams_update`: `PATCH /api/v1/people/teams/{team_id}`.
export function updateTeam(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const teamId = pathUuid(c, "team_id");
    const request = await jsonBody(c, GroupMetadataUpdateSchema);
    actor.require("people:write");
    validateDescription(request.description);
    const summary = await groups.update(
      state,
      GroupTable.Team,
      teamId,
      request.description,
      request.lead_id ?? undefined,
    );
    await auditWrite(state, actor, "people.team_update", `team:${teamId}`, {
      description: summary.description ?? null,
      lead_id: summary.lead_id ?? null,
    });
    return c.json(serializeGroupSummary(summary));
  };
}

/// `people.teams_delete`: `DELETE /api/v1/people/teams/{team_id}`.
export function deleteTeam(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const teamId = pathUuid(c, "team_id");
    actor.require("people:admin");
    await groups.delete(state, GroupTable.Team, teamId);
    await auditWrite(state, actor, "people.team_delete", `team:${teamId}`, null);
    return c.body(null, 204);
  };
}

/// `people.team_members`: `GET /api/v1/people/teams/{team_id}/members`.
export function teamMembers(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const teamId = pathUuid(c, "team_id");
    actor.require("people:read");
    const members = await groups.teamMembers(state, teamId);
    await complete(state, members, "keep");
    return c.json(serializeTeamMembers({ team_id: teamId, items: members, next_cursor: null }));
  };
}

/// `people.team_member_add`: `PUT /api/v1/people/teams/{team_id}/members/{person_id}`.
export function addTeamMember(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const [teamId, personId] = pathUuids(c, ["team_id", "person_id"]) as [string, string];
    actor.require("people:write");
    await groups.addTeamMember(state, teamId, personId);
    await auditWrite(state, actor, "people.team_member_add", `team:${teamId}/person:${personId}`, null);
    return c.body(null, 204);
  };
}

/// `people.team_member_remove`: `DELETE /api/v1/people/teams/{team_id}/members/{person_id}`.
export function removeTeamMember(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const [teamId, personId] = pathUuids(c, ["team_id", "person_id"]) as [string, string];
    actor.require("people:write");
    await groups.removeTeamMember(state, teamId, personId);
    await auditWrite(state, actor, "people.team_member_remove", `team:${teamId}/person:${personId}`, null);
    return c.body(null, 204);
  };
}

/// A person id, or any of their emails.
export async function resolvePerson(state: AppState, raw: string): Promise<string> {
  const trimmed = raw.trim();
  const parsed = parseUuid(trimmed);
  if (typeof parsed === "string") return parsed;
  const owner = await emails.owner(state.db().sql, trimmed.toLowerCase());
  if (owner === undefined) throw OmzError.notFound("person");
  return owner;
}

/// `people.invite`: `POST /api/v1/people/{id}/invite?expires_in_days=&email_editable=`.
export function invite(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const headers = c.req.raw.headers;
    const raw = pathParam(c, "id");
    const options = queryParams(c, InviteOptionsSchema);
    actor.require("people:write");
    const id = await resolvePerson(state, raw);
    const issued = await invites.issue(state, actor, headers, id, options);
    return c.json(serializeIssuedInvite(issued), 201);
  };
}

/// `people.invite_revoke`: `DELETE /api/v1/people/{id}/invite`.
export function inviteRevoke(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const raw = pathParam(c, "id");
    actor.require("people:write");
    const id = await resolvePerson(state, raw);
    await invites.revoke(state, actor, id);
    return c.body(null, 204);
  };
}

/// `people.invite_open`: `POST /api/v1/people/invites/open` (no sign-in needed).
export function inviteOpen(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const headers = c.req.raw.headers;
    const request = await jsonBody(c, InviteTokenSchema);
    return c.json(serializeInviteView(await invites.open(state, headers, request.token)));
  };
}

/// `people.invite_accept`: `POST /api/v1/people/invites/accept` (no sign-in needed).
export function inviteAccept(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const request = await jsonBody(c, AcceptInviteSchema);
    return invites.accept(state, request);
  };
}

async function personEmails(state: AppState, id: string): Promise<PersonEmails> {
  const person = await store.findPerson(state.db().sql, id);
  await emails.fill(state.db().sql, [person]);
  return serializePersonEmails(personEmailsOf(person));
}

/// `people.emails`: `GET /api/v1/people/{id}/emails`.
export function emailsList(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const raw = pathParam(c, "id");
    actor.require("people:read");
    const id = await resolvePerson(state, raw);
    return c.json(await personEmails(state, id));
  };
}

/// `people.email_add`: `POST /api/v1/people/{id}/emails`.
export function emailAdd(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const raw = pathParam(c, "id");
    const request = await jsonBody(c, EmailWriteSchema);
    const id = await resolvePerson(state, raw);
    authorizeSelfOrWrite(actor, id);
    await emails.add(state, actor, id, request.email);
    return c.json(await personEmails(state, id), 201);
  };
}

/// `people.email_remove`: `DELETE /api/v1/people/{id}/emails/{email}`.
export function emailRemove(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const [raw, email] = pathTuple(c, [
      ["id", "string"],
      ["email", "string"],
    ]);
    const id = await resolvePerson(state, raw);
    authorizeSelfOrWrite(actor, id);
    await emails.remove(state, actor, id, email);
    return c.json(await personEmails(state, id));
  };
}

/// `people.email_primary`: `POST /api/v1/people/{id}/emails/{email}/primary`.
export function emailPrimary(state: AppState) {
  return async (c: Ctx): Promise<Response> => {
    const actor = actorOf(c);
    const [raw, email] = pathTuple(c, [
      ["id", "string"],
      ["email", "string"],
    ]);
    const id = await resolvePerson(state, raw);
    authorizeSelfOrWrite(actor, id);
    await emails.makePrimary(state, actor, id, email);
    return c.json(await personEmails(state, id));
  };
}

/// The answer for a photo: 304 with an empty body when `If-None-Match` names its ETag or is `*`.
export function photoResponse(
  id: string,
  version: number,
  bytes: Uint8Array,
  contentType: string,
  requestHeaders: Headers,
): Response {
  const entityTag = etag(id, version);
  const ifNoneMatch = requestHeaders.get("if-none-match");
  const notModified = ifNoneMatch !== null && (ifNoneMatch === entityTag || ifNoneMatch === "*");
  checkHeaderValue(contentType);
  checkHeaderValue(entityTag);
  const headers = new Headers();
  headers.set("content-type", contentType);
  headers.set("cache-control", "private, max-age=300");
  headers.set("etag", entityTag);
  return new Response(notModified ? null : bytes, { status: notModified ? 304 : 200, headers });
}

/// `HeaderValue::from_str`: every byte visible (32 to 126, or above) or a tab; else `invalid_header`.
function checkHeaderValue(value: string): void {
  for (const byte of new TextEncoder().encode(value)) {
    if (!((byte >= 32 && byte !== 127) || byte === 9)) {
      throw OmzError.badRequest("invalid_header", "invalid photo response header: failed to parse header value");
    }
  }
}

export function splitName(name: string): [string, string] {
  const space = name.indexOf(" ");
  if (space === -1) return [name, ""];
  return [name.slice(0, space), name.slice(space + 1).trim()];
}

/// A plain `Option` field of a PATCH body that was given (`null` and missing both mean not given).
function given(value: unknown): boolean {
  return value !== undefined && value !== null;
}

export function updateFields(update: UpdatePerson): string[] {
  const fields: string[] = [];
  if (given(update.name)) fields.push("name");
  if (given(update.title)) fields.push("title");
  if (update.department_id !== undefined) fields.push("department_id");
  if (update.manager_id !== undefined) fields.push("manager_id");
  if (given(update.phone)) fields.push("phone");
  if (given(update.location)) fields.push("location");
  if (given(update.timezone)) fields.push("timezone");
  if (given(update.pronouns)) fields.push("pronouns");
  if (given(update.bio)) fields.push("bio");
  if (given(update.status_text)) fields.push("status_text");
  if (given(update.status_emoji)) fields.push("status_emoji");
  if (given(update.start_date)) fields.push("start_date");
  return fields;
}

export function validateDescription(description: string): void {
  if ([...description].length > 2000) {
    throw OmzError.field("invalid_description", "description", "Use at most 2000 characters");
  }
}

async function auditWrite(state: AppState, actor: Actor, action: string, target: string, data: unknown): Promise<void> {
  await state.db().sql.begin(async (tx) => {
    await audit.record(tx, actor, action, target, data);
  });
}

function invalidMultipart(): OmzError {
  return OmzError.badRequest("invalid_multipart", "expected one multipart file field named file");
}

/// `invalid_multipart_source`: any `MultipartError`, whose `Display` is always the same text.
function invalidMultipartSource(): OmzError {
  return OmzError.badRequest(
    "invalid_multipart",
    "multipart upload could not be read: Error parsing `multipart/form-data` request",
  );
}

/// `read_photo` reads the `file` field's content type and bytes.
/// Every `MultipartError` becomes `invalid_multipart_source`.
/// This covers axum's `Multipart` and core's [`Multipart`].
/// Core uses multer 3.1 and limits the body to the route's `DefaultBodyLimit`.
async function readPhoto(form: Multipart): Promise<[string, Uint8Array]> {
  let selected: [string, Uint8Array] | undefined;
  for (;;) {
    const field = await multipartStep(() => form.nextField());
    if (field === null) break;
    if (field.name !== "file") continue;
    if (selected !== undefined) throw invalidMultipart();
    if (field.contentType === null) throw invalidMultipart();
    const contentType = field.contentType;
    const bytes = await multipartStep(() => field.bytes());
    selected = [contentType, bytes];
  }
  if (selected === undefined) throw invalidMultipart();
  return selected;
}

/// `.map_err(|source| invalid_multipart_source(&source))` on one multipart call.
async function multipartStep<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (error instanceof MultipartError) throw invalidMultipartSource();
    throw error;
  }
}
