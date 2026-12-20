//! Google's own word about the person who just signed in, for the Google-only lock.
//!
//! Keycloak's token is not enough. Keycloak marks an email verified when it trusts the provider,
//! and it links a Google account to an existing person with the same email without asking Google.
//! So while the lock is on, Keycloak keeps Google's token response for each account (lock-kc.ts),
//! and the server reads it with the person's fresh access token to check the claims of Google's ID token.

import { decodeJwt } from "jose";

import type { AppState } from "../../core/index.ts";
import { logger } from "../../core/index.ts";
import { IdClaimsSchema, type IdClaims } from "./lock-api.ts";
import { baseUrl, join, realmName } from "./kc.ts";

/// The identity provider alias of Google sign-in.
const GOOGLE = "google";
/// How long the server waits for Keycloak's copy of Google's token during a sign-in.
const READ_TIMEOUT_MS = 10_000;

/// The claims of the ID token Google sent for this sign-in, read through Keycloak's broker token endpoint
/// with the person's `accessToken`. `undefined` when they cannot be read: Keycloak did not answer, answered
/// an error, or kept no ID token. Then the sign-in does not finish, and nothing is decided on Keycloak's word.
export async function googleClaims(state: AppState, accessToken: string): Promise<IdClaims | undefined> {
  const url = join(baseUrl(state), ["realms"], [await realmName(state.db().sql)], ["broker", GOOGLE, "token"]);
  const log = logger("omz_identity");
  try {
    const response = await state
      .http()
      .fetch(url, { headers: { authorization: `Bearer ${accessToken}` }, timeoutMs: READ_TIMEOUT_MS });
    const body = await response.text();
    if (!response.ok) {
      log.warn("no Google token for this sign-in", { status: response.status });
      return undefined;
    }
    const claims = idTokenClaims(body);
    if (claims === undefined) log.warn("the Google token for this sign-in has no ID token");
    return claims;
  } catch (error) {
    log.warn("could not read the Google token", { error: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}

/// The claims of the `id_token` in a provider's token response: JSON, or a form-encoded body from older providers.
/// `undefined` without an ID token; empty when its claims are not what Google sends.
export function idTokenClaims(body: string): IdClaims | undefined {
  let idToken: unknown;
  try {
    idToken = (JSON.parse(body) as Record<string, unknown>)["id_token"];
  } catch {
    idToken = new URLSearchParams(body).get("id_token") ?? undefined;
  }
  if (typeof idToken !== "string") return undefined;
  try {
    const parsed = IdClaimsSchema.safeParse(decodeJwt(idToken));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}
