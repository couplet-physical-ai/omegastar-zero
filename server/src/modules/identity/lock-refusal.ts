//! What a refused sign-in under the Google-only lock leaves behind in Keycloak, undone.
//!
//! Keycloak finishes its part before the server checks the account. It may have made a new user,
//! or linked the Google account to a user with the same email, even an unverified one.
//! It also holds a session.
//!
//! After a refusal none of that stays. The sessions end, so another Google account can be picked.
//! A user Keycloak made during this sign-in is removed, so refused accounts do not collect.
//! On an existing user the Google link is removed,
//! so the refused account cannot sign in as that person once the lock is off.

import type { AppState } from "../../core/index.ts";
import { logger, OmzError } from "../../core/index.ts";
import { Keycloak } from "./kc.ts";

/// The identity provider alias of Google sign-in.
const GOOGLE = "google";
/// Clock difference allowed between the database (when the sign-in began) and Keycloak (when it made the user).
const CLOCK_SLACK_MS = 5000;

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/// Ends `user`'s Keycloak sessions, as when Google's claims for the sign-in could not be read.
/// The account and its links stay: the next sign-in checks Google's claims again.
export async function endSignIn(state: AppState, user: string): Promise<void> {
  try {
    const kc = await Keycloak.new(state);
    await kc.send(kc.request("POST", kc.url(["users", user, "logout"])), "logout");
  } catch (error) {
    logger("omz_identity").warn("unfinished sign-in: could not end the sessions", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/// Undoes Keycloak's side of a refused sign-in by `user`, which began at `startedMs` (epoch milliseconds).
/// Each step that fails is logged and the rest still run; the refusal is answered either way.
export async function undoRefusedSignIn(state: AppState, user: string, startedMs: number | undefined): Promise<void> {
  const log = logger("omz_identity");
  const failed = (what: string) => (error: unknown) => {
    log.warn(`refused sign-in: could not ${what}`, { error: error instanceof Error ? error.message : String(error) });
  };
  let kc: Keycloak;
  try {
    kc = await Keycloak.new(state);
  } catch (error) {
    failed("reach Keycloak")(error);
    return;
  }
  await kc.send(kc.request("POST", kc.url(["users", user, "logout"])), "logout").catch(failed("end the sessions"));
  const made = await madeDuringSignIn(kc, user, startedMs).catch((error: unknown) => {
    failed("read the user")(error);
    return false;
  });
  if (made) {
    await kc.deleteUser(user).catch(failed("remove the user Keycloak made"));
    return;
  }
  const link = kc.url(["users", user, "federated-identity", GOOGLE]);
  await kc.send(kc.request("DELETE", link), "identity provider link").catch((error: unknown) => {
    // No link to remove (the user signed in through a session it already had) is fine.
    if (!(error instanceof OmzError && error.kind === "not_found")) failed("remove the Google link")(error);
  });
}

/// Whether Keycloak made `user` during the sign-in that began at `startedMs`: created since then, with no password
/// or passkey. A user who existed before, such as an invited person, is never one.
async function madeDuringSignIn(kc: Keycloak, user: string, startedMs: number | undefined): Promise<boolean> {
  if (startedMs === undefined) return false;
  const rep = await kc.getJson(kc.url(["users", user]), "user", record);
  const created = rep["createdTimestamp"];
  if (typeof created !== "number" || created < startedMs - CLOCK_SLACK_MS) return false;
  const credentials = await kc.getJson(kc.url(["users", user, "credentials"]), "credential", (value) =>
    Array.isArray(value) ? value : [],
  );
  return credentials.length === 0;
}
