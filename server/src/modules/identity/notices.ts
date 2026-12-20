//! Notifications the Access module sends.

import type { Actor, AppState } from "../../core/index.ts";
import { Kind, Notification, nameOf, send } from "../notify/index.ts";
import { actorRoles } from "./auth.ts";

/// "Ada gave you the editor role." for one role, "…the editor and viewer roles." for more.
export function roleMessage(by: string, roles: string[]): string {
  if (roles.length === 0) return `${by} changed your roles.`;
  if (roles.length === 1) return `${by} gave you the ${roles[0]} role.`;
  const last = roles[roles.length - 1];
  return `${by} gave you the ${roles.slice(0, -1).join(", ")} and ${last} roles.`;
}

/// Tells `person` about roles they were just given, unless they gave them to themselves.
export async function rolesGranted(state: AppState, actor: Actor, person: string, granted: string[]): Promise<void> {
  const roles = actorRoles([...granted]);
  if (roles.length === 0 || actor.person() === person) return;
  const by = actor.person();
  const name = by !== undefined ? await nameOf(state, by) : "An admin";
  const notification: Notification = {
    ...Notification.new(Kind.AccessRole, "You have a new role", roleMessage(name, roles), `/people/${person}`),
    actor: by ?? null,
    // `json!({"roles": roles})`.
    data: { roles },
  };
  await send(state, person, notification);
}
