//! Notifications the Passwords module sends about the Shared vault.

import { type Actor, type AppState, logger } from "../../core/index.ts";
import { Kind, Notification, nameOf, personByEmail, send } from "../notify/index.ts";
import { VaultAdmin, type VaultUser } from "./admin.ts";

const log = logger("omz_vault::notices");

/// A proxied request that someone may want to hear about once Vaultwarden accepts it.
export type Notice = "Quiet" | "Registered" | "Confirmed";
export const Notice = {
  Quiet: "Quiet",
  /// Someone finished setting up their vault account and now waits for Shared.
  Registered: "Registered",
  /// An admin confirmed members of an organization.
  Confirmed: "Confirmed",

  /// What a proxied `method` `path` calls for. `method` is compared exactly, as `http::Method` does.
  of(method: string, path: string): Notice {
    const registered =
      path === "/vault/identity/accounts/register/finish" || path === "/vault/api/accounts/register";
    const confirmed = path.startsWith("/vault/api/organizations/") && path.endsWith("/confirm");
    if (method === "POST" && registered) return "Registered";
    if (method === "POST" && confirmed) return "Confirmed";
    return "Quiet";
  },
} as const;

async function users(state: AppState): Promise<VaultUser[]> {
  try {
    return await VaultAdmin.new(state).users();
  } catch (error) {
    // `%error`: the error's Display, which is its message.
    log.warn("cannot list vault accounts for a notification", { error });
    return [];
  }
}

/// The emails already in Shared, read before a confirm so the newly confirmed stand out after it.
export async function before(state: AppState, notice: Notice): Promise<string[]> {
  if (notice !== Notice.Confirmed) return [];
  return inShared(await users(state));
}

function inShared(listed: readonly VaultUser[]): string[] {
  return listed.filter((user) => user.sharedOrg() !== undefined).map((user) => user.email.toLowerCase());
}

/// Sends what `notice` calls for, after Vaultwarden accepted the request.
export async function after(state: AppState, actor: Actor, notice: Notice, earlier: readonly string[]): Promise<void> {
  const by = actor.person();
  if (by === undefined) return;
  switch (notice) {
    case "Quiet":
      return;
    case "Registered":
      return waiting(state, actor, by);
    case "Confirmed":
      return admitted(state, by, earlier);
  }
}

/// Tells every manager of Shared that the newly registered person waits to be let in.
async function waiting(state: AppState, actor: Actor, by: string): Promise<void> {
  if (actor.data.kind !== "user") return;
  const email = actor.data.email;
  const who = await nameOf(state, by);
  for (const manager of await users(state)) {
    const manages = manager.sharedOrg()?.manages() ?? false;
    if (!manages || manager.is(email)) continue;
    const person = await personByEmail(state, manager.email);
    if (person === null || person === undefined) continue;
    const notification: Notification = {
      ...Notification.new(
        Kind.PasswordsWaiting,
        `${who} is waiting for Shared access`,
        "Open Passwords to let them into the Shared vault.",
        "/passwords",
      ),
      actor: by,
      data: { email },
    };
    await send(state, person, notification);
  }
}

/// Tells each person who just got into Shared that they can open it now.
async function admitted(state: AppState, by: string, earlier: readonly string[]): Promise<void> {
  const who = await nameOf(state, by);
  for (const email of inShared(await users(state))) {
    if (earlier.includes(email)) continue;
    const person = await personByEmail(state, email);
    if (person === null || person === undefined) continue;
    const notification: Notification = {
      ...Notification.new(
        Kind.PasswordsShared,
        "You have Shared access",
        `${who} let you into the Shared vault.`,
        "/passwords",
      ),
      actor: by,
    };
    await send(state, person, notification);
  }
}

