// Sends notifications about connection access requests.

import { type AppState, logger, OmzError, sortKeys } from "../../core/index.ts";
import { Keycloak } from "../identity/index.ts";
import { Kind, nameOf, Notification, send } from "../notify/index.ts";
import type { RequestRow } from "./rows.ts";

const log = logger("omz_connections::notices");

/// The connection's name, or its slug when the database cannot say.
async function connectionName(state: AppState, request: RequestRow): Promise<string> {
  const db = state.dbIfAttached();
  let name: string | null = null;
  if (db !== undefined) {
    try {
      const rows = await db.sql.unsafe("SELECT name FROM omz.connections WHERE id = $1", [request.connection_id]);
      name = (rows[0]?.["name"] as string | undefined) ?? null;
    } catch {
      name = null;
    }
  }
  return name ?? request.connection_slug;
}

/// Who decides on requests for a connection: its approvers, people and group members,
/// or the people holding `admin` or `connections:admin` when it names none.
async function deciders(state: AppState, connection: string): Promise<string[]> {
  let rows: { target_kind: string; target_id: string }[];
  try {
    rows = [
      ...(await state
        .db()
        .sql.unsafe("SELECT target_kind, target_id FROM omz.connections_approvers WHERE connection_id = $1", [
          connection,
        ])),
    ] as unknown as { target_kind: string; target_id: string }[];
  } catch (error) {
    throw OmzError.from(error);
  }
  const people = rows.filter((row) => row.target_kind === "person").map((row) => row.target_id);
  const groups = rows.filter((row) => row.target_kind === "group").map((row) => row.target_id);
  if (rows.length === 0 || groups.length > 0) {
    const kc = await Keycloak.new(state);
    const users: { id: string }[] = [];
    for (const group of groups) {
      users.push(...(await kc.groupMembers(group)));
    }
    if (rows.length === 0) {
      users.push(...(await kc.roleUsers("admin")));
      users.push(...(await kc.roleUsers("connections:admin")));
    }
    people.push(...users.map((user) => user.id));
  }
  // `sort_unstable` + `dedup` on `Uuid`: byte order, which is the order of the lower-case hyphenated text.
  const sorted = people.map((id) => id.toLowerCase()).toSorted();
  return sorted.filter((id, index) => index === 0 || sorted[index - 1] !== id);
}

/// `{"request_id", "connection", "level"}` as `json!` built it (a `Value`, so keys sorted).
function noticeData(request: RequestRow): unknown {
  return sortKeys({ request_id: request.id, connection: request.connection_slug, level: request.level });
}

/// What approvers hear about `request`, which `who` made for connection `name`.
export function requestNotice(request: RequestRow, who: string, name: string): Notification {
  return {
    ...Notification.new(Kind.ConnectionRequest, `${who} asks for access`, request.reason, "/connections"),
    subtitle: `${name} · ${request.level} access`,
    actor: request.requester,
    thread: `connections:${request.connection_slug}`,
    data: noticeData(request),
  };
}

/// What the requester hears once `decider`, named `who`, decided; `null` while it is pending.
export function decisionNotice(request: RequestRow, decider: string, who: string, name: string): Notification | null {
  let kind: Kind;
  let verb: string;
  switch (request.status) {
    case "approved":
      [kind, verb] = [Kind.ConnectionApproved, "approved"];
      break;
    case "denied":
      [kind, verb] = [Kind.ConnectionDenied, "denied"];
      break;
    default:
      return null;
  }
  return {
    ...Notification.new(kind, `Access to ${name} ${verb}`, `${who} ${verb} your ${request.level} access.`, "/connections"),
    actor: decider,
    thread: `connections:${request.connection_slug}`,
    data: noticeData(request),
  };
}

/// Asks everyone who may decide on `request`, except the requester, to approve or deny it.
export async function requested(state: AppState, request: RequestRow): Promise<void> {
  let people: string[];
  try {
    people = await deciders(state, request.connection_id);
  } catch (error) {
    log.warn("cannot find who decides on an access request", { error: describe(error), request: request.id });
    return;
  }
  const who = await nameOf(state, request.requester);
  const notification = requestNotice(request, who, await connectionName(state, request));
  for (const person of people.filter((someone) => someone !== request.requester)) {
    await send(state, person, structuredClone(notification));
  }
}

/// Tells the requester how `decider` decided, unless they decided on their own request.
export async function decided(state: AppState, request: RequestRow, decider: string): Promise<void> {
  if (decider === request.requester) return;
  const who = await nameOf(state, decider);
  const name = await connectionName(state, request);
  const notification = decisionNotice(request, decider, who, name);
  if (notification !== null) await send(state, request.requester, notification);
}

/// `%error`: the error's Display text.
function describe(error: unknown): string {
  if (error instanceof OmzError) return error.message;
  return error instanceof Error ? error.message : String(error);
}
