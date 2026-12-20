//! Notifications the Access module sends.

import type { Actor, AppState } from "../../core/index.ts";
import { Kind, Notification, nameOf, send } from "../notify/index.ts";
import { actorRoles } from "./auth.ts";

/// What each level of a module lets a person do, in words.
const LEVEL_WORDS: Record<string, string> = { read: "read", write: "read and write", admin: "admin" };

/// "Ada gave you the editor role." for one role, "…the editor and viewer roles." for more.
/// A module permission reads as the module's name and what it allows: "access to Tasks (read and write)".
/// `name` gives a module id's name.
export function roleMessage(by: string, roles: string[], name: (module: string) => string = (module) => module): string {
  if (roles.length === 0) return `${by} changed your roles.`;
  const permissions = roles.map((role) => permissionWords(role, name));
  if (permissions.every((words) => words === undefined)) {
    if (roles.length === 1) return `${by} gave you the ${roles[0]} role.`;
    const last = roles[roles.length - 1];
    return `${by} gave you the ${roles.slice(0, -1).join(", ")} and ${last} roles.`;
  }
  const items = roles.map((role, i) => permissions[i] ?? `the ${role} role`);
  if (items.length === 1) return `${by} gave you ${items[0]}.`;
  return `${by} gave you ${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}.`;
}

/// "access to Tasks (read and write)" for `tasks:write`; `undefined` for a role that is no module permission.
function permissionWords(role: string, name: (module: string) => string): string | undefined {
  const colon = role.lastIndexOf(":");
  if (colon < 1) return undefined;
  const level = role.slice(colon + 1);
  const words = Object.hasOwn(LEVEL_WORDS, level) ? LEVEL_WORDS[level] : level.replace(/[_-]+/g, " ");
  return `access to ${name(role.slice(0, colon))} (${words})`;
}

/// The name people read for a module id: its own name, `x.vendor_list` as Vendor list API, else the id.
function moduleName(state: AppState, id: string): string {
  const named = state.module(id)?.spec.name;
  if (named !== undefined) return named;
  if (id.startsWith("x.") && id.length > 2) {
    const words = id.slice(2).replace(/[_-]+/g, " ").trim();
    return `${words.charAt(0).toUpperCase()}${words.slice(1)} API`;
  }
  return id;
}

/// Tells `person` about roles they were just given, unless they gave them to themselves.
export async function rolesGranted(state: AppState, actor: Actor, person: string, granted: string[]): Promise<void> {
  const roles = actorRoles([...granted]);
  if (roles.length === 0 || actor.person() === person) return;
  const by = actor.person();
  const name = by !== undefined ? await nameOf(state, by) : "An admin";
  const notification: Notification = {
    ...Notification.new(Kind.AccessRole, "You have a new role", roleMessage(name, roles, (id) => moduleName(state, id)), `/people/${person}`),
    actor: by ?? null,
    // `json!({"roles": roles})`.
    data: { roles },
  };
  await send(state, person, notification);
}
