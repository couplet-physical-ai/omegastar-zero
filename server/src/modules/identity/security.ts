// Your own sign-in methods and an admin's recovery tools for someone else's account: passkeys and passwords.

import type { Context } from "hono";
import { z } from "zod";

import {
  type Actor,
  type AppState,
  type OmzEnv,
  OmzError,
  Secret,
  actorOf,
  audit,
  jsonBody,
  pathParam,
  pathUuid,
  queryParams,
  serde,
  settings,
  usize,
} from "../../core/index.ts";
import { forgetUser, userInfo } from "./auth.ts";
import { GOOGLE_SETTING } from "./bootstrap.ts";
import {
  PASSKEY,
  Passkey,
  WaysIn,
  checkNewPassword,
  generatePassword,
  label,
  policyRefusal,
} from "./credentials.ts";
import { passkeysUnavailable } from "./flows.ts";
import { Oidc, type PageQuery, page } from "./http.ts";
import { Keycloak, type PasswordKind } from "./kc.ts";

const READ = "access:read";
const ADMIN = "access:admin";

/// How a person signs in, as they or an admin see it.
export interface Security {
  /// Whether the account has a password.
  password: boolean;
  /// Whether the password is temporary and must be changed at the next sign-in.
  password_temporary: boolean;
  passkeys: Passkey[];
  /// Whether this server offers passkeys; browsers allow them only on a domain name.
  passkeys_available: boolean;
  /// Why passkeys are not available: `no_domain`, or null.
  unavailable_reason: string | null;
  /// Identity providers the account is linked to, such as `google`.
  linked: string[];
}

async function googleOn(state: AppState): Promise<boolean> {
  const on = await settings.get<boolean>(state.db().sql, GOOGLE_SETTING, (value) => z.boolean().parse(value));
  return on ?? false;
}

/// How `person` can sign in; a linked provider counts only while its sign-in is on.
async function waysIn(state: AppState, kc: Keycloak, user: string): Promise<[WaysIn, string[]]> {
  const credentials = await kc.credentials(user);
  const linked = await kc.linkedProviders(user);
  const usable = (await googleOn(state)) ? linked.filter((p) => p === "google").length : 0;
  return [WaysIn.of(credentials, usable), linked];
}

async function securityOf(state: AppState, kc: Keycloak, user: string): Promise<Security> {
  const [ways, linked] = await waysIn(state, kc, user);
  const actions = await kc.requiredActions(user);
  const unavailable = await passkeysUnavailable(state.db().sql);
  return {
    password: ways.password,
    password_temporary: ways.password && actions.some((a) => a === "UPDATE_PASSWORD"),
    passkeys: ways.passkeys.map((rep) => Passkey.from(rep)),
    passkeys_available: unavailable === undefined,
    unavailable_reason: unavailable ?? null,
    linked,
  };
}

function person(actor: Actor): string {
  const id = actor.person();
  if (id === undefined) throw OmzError.unauthorized();
  return id;
}

async function record(
  state: AppState,
  actor: Actor,
  action: string,
  user: string,
  data: unknown,
): Promise<void> {
  await audit.record(state.db().sql, actor, action, `user:${user}`, data);
}

/// GET /api/me/security (me.security)
export const getSecurity = (state: AppState) => async (c: Context<OmzEnv>) => {
  const actor = actorOf(c);
  const id = person(actor);
  const kc = await Keycloak.new(state);
  return c.json(await securityOf(state, kc, id), 200);
};

/// `PageQuery` of http.rs: `?limit=&cursor=`, `limit` a `usize`.
export const PageQuerySchema = serde(
  z.object({
    limit: usize().optional().describe("Items per page, 50 by default, 200 at most."),
    cursor: z.string().optional().describe("`next_cursor` of the previous page."),
  }),
  { name: "PageQuery" },
);

/// GET /api/me/passkeys (me.passkeys_list)
export const listPasskeys = (state: AppState) => async (c: Context<OmzEnv>) => {
  const query: PageQuery = queryParams(c, PageQuerySchema);
  const actor = actorOf(c);
  const id = person(actor);
  const kc = await Keycloak.new(state);
  const credentials = await kc.credentials(id);
  const passkeys = credentials.filter((cred) => cred.kind === PASSKEY).map((rep) => Passkey.from(rep));
  return c.json(page(passkeys, query), 200);
};

export const RenameSchema = serde(
  z.object({
    label: z.string().describe("1 to 100 characters, such as `Work laptop`."),
  }),
  { name: "Rename" },
);
export type Rename = z.output<typeof RenameSchema>;

/// PATCH /api/me/passkeys/{id} (me.passkey_rename)
export const renamePasskey = (state: AppState) => async (c: Context<OmzEnv>) => {
  const id = pathParam(c, "id");
  const body: Rename = await jsonBody(c, RenameSchema);
  const actor = actorOf(c);
  const owner = person(actor);
  const name = label(body.label);
  const kc = await Keycloak.new(state);
  const [ways] = await waysIn(state, kc, owner);
  const passkey: Passkey = Passkey.from(ways.passkey(id));
  await kc.renameCredential(owner, id, name);
  await record(state, actor, "access.passkey.rename", owner, { passkey: id, label: name });
  passkey.label = name;
  return c.json(passkey, 200);
};

/// DELETE /api/me/passkeys/{id} (me.passkey_delete)
export const deletePasskey = (state: AppState) => async (c: Context<OmzEnv>) => {
  const id = pathParam(c, "id");
  const actor = actorOf(c);
  const owner = person(actor);
  const kc = await Keycloak.new(state);
  (await waysIn(state, kc, owner))[0].checkPasskeyRemoval(id);
  await kc.deleteCredential(owner, id);
  await record(state, actor, "access.passkey.delete", owner, { passkey: id });
  return c.body(null, 204);
};

export const NewPasswordSchema = serde(
  z.object({
    current: z
      .string()
      .optional()
      .describe("Your current password; required when the account has one.")
      .meta({ type: ["string", "null"] }),
    new: z.string(),
  }),
  { name: "NewPassword" },
);
export type NewPassword = z.output<typeof NewPasswordSchema>;

/// POST /api/me/password (me.password_set)
export const setPassword = (state: AppState) => async (c: Context<OmzEnv>) => {
  const body: NewPassword = await jsonBody(c, NewPasswordSchema);
  const actor = actorOf(c);
  const id = person(actor);
  checkNewPassword("new", body.new);
  const kc = await Keycloak.new(state);
  const [ways] = await waysIn(state, kc, id);
  if (ways.password) {
    const email = (await userInfo(state, id)).email;
    const current = body.current ?? "";
    const check = await (await Oidc.load(state)).checkPassword(state, email, current);
    if (check === "Wrong") throw wrongPassword();
  } else if (actor.kind() !== "user") {
    throw OmzError.domain(
      403,
      "session_required",
      "an API key cannot set the first password of an account",
      "Sign in to the app with a passkey and set the password there.",
    );
  }
  try {
    await kc.resetPassword(id, new Secret(body.new), "Permanent" satisfies PasswordKind);
  } catch (error) {
    throw policyRefusal("new", error);
  }
  const action = ways.password ? "access.password.change" : "access.password.set";
  await record(state, actor, action, id, {});
  return c.body(null, 204);
};

export function wrongPassword(): OmzError {
  return OmzError.domain(
    403,
    "wrong_password",
    "the current password is not right",
    "Check your current password. An admin can reset it if you lost it.",
  );
}

/// DELETE /api/me/password (me.password_remove)
export const removePassword = (state: AppState) => async (c: Context<OmzEnv>) => {
  const actor = actorOf(c);
  const id = person(actor);
  const kc = await Keycloak.new(state);
  (await waysIn(state, kc, id))[0].checkPasswordRemoval();
  await kc.removePassword(id);
  await record(state, actor, "access.password.remove", id, {});
  return c.body(null, 204);
};

/// GET /api/v1/access/users/{id}/security (access.user_security)
export const userSecurity = (state: AppState) => async (c: Context<OmzEnv>) => {
  const id = pathUuid(c, "id");
  const actor = actorOf(c);
  actor.require(READ);
  const kc = await Keycloak.new(state);
  await kc.getUser(id);
  return c.json(await securityOf(state, kc, id), 200);
};

export const ResetPasswordSchema = serde(
  z.object({
    password: z
      .string()
      .optional()
      .describe("The new password; the server makes one up when absent.")
      .meta({ type: ["string", "null"] }),
    temporary: z
      .boolean()
      .optional()
      .describe("Whether the person must choose a new password at their next sign-in. True by default.")
      .meta({ type: ["boolean", "null"] }),
  }),
  { name: "ResetPassword" },
);
export type ResetPassword = z.output<typeof ResetPasswordSchema>;

/// The password the server made up, shown only here; null when the caller chose it.
export interface ResetAnswer {
  password: string | null;
  temporary: boolean;
}

/// POST /api/v1/access/users/{id}/password (access.user_password_reset)
export const resetPassword = (state: AppState) => async (c: Context<OmzEnv>) => {
  const id = pathUuid(c, "id");
  const body: ResetPassword = await jsonBody(c, ResetPasswordSchema);
  const actor = actorOf(c);
  actor.require(ADMIN);
  const temporary = body.temporary ?? true;
  let password: string;
  let generated: boolean;
  if (body.password !== undefined) {
    checkNewPassword("password", body.password);
    password = body.password;
    generated = false;
  } else {
    password = generatePassword();
    generated = true;
  }
  const kc = await Keycloak.new(state);
  await kc.getUser(id);
  const kind: PasswordKind = temporary ? "Temporary" : "Permanent";
  try {
    await kc.resetPassword(id, new Secret(password), kind);
  } catch (error) {
    throw policyRefusal("password", error);
  }
  forgetUser(id);
  await record(state, actor, "access.password.reset", id, { temporary, generated });
  const answer: ResetAnswer = { password: generated ? password : null, temporary };
  return c.json(answer, 200);
};

/// How many passkeys were removed.
export interface Cleared {
  removed: number;
}

/// DELETE /api/v1/access/users/{id}/passkeys (access.user_passkeys_clear)
export const clearPasskeys = (state: AppState) => async (c: Context<OmzEnv>) => {
  const id = pathUuid(c, "id");
  const actor = actorOf(c);
  actor.require(ADMIN);
  const kc = await Keycloak.new(state);
  await kc.getUser(id);
  const [ways] = await waysIn(state, kc, id);
  if (ways.passkeys.length > 0 && !ways.password && ways.providers === 0) {
    throw OmzError.conflict(
      "last_credential",
      "this person signs in only with passkeys; reset their password first",
    );
  }
  for (const passkey of ways.passkeys) {
    await kc.deleteCredential(id, passkey.id);
  }
  const removed = ways.passkeys.length;
  await record(state, actor, "access.passkeys.clear", id, { removed });
  const cleared: Cleared = { removed };
  return c.json(cleared, 200);
};
