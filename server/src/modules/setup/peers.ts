//! The calls setup makes into the identity, people, vault and chat modules.

import {
  ADMIN,
  type AppState,
  OmzError,
  Secret,
  SETUP_COMPLETE,
  settings,
  string,
} from "../../core/index.ts";
import { bootstrap as chatBootstrap } from "../chat/index.ts";
import {
  configureGoogle as identityConfigureGoogle,
  createApiKey,
  createSession,
  bootstrap as identityBootstrap,
  Keycloak,
  PUBLIC_URL_SETTING,
  reconfigure,
  setPublicUrl,
} from "../identity/index.ts";
import { bouncer } from "../notify/index.ts";
import { createPerson } from "../people/index.ts";
import { bootstrap as vaultBootstrap } from "../vault/index.ts";

export { chatBootstrap, identityBootstrap, vaultBootstrap };
/// Stores the public URL, then applies it with identity's `reconfigure`: Keycloak's redirect URIs,
/// web origins and frontend URL, Google sign-in's state and the passkey policy for its domain.
export { setPublicUrl };

/// `omz_notify::bouncer::zulip_env`: the environment Zulip needs to reach the push bouncer.
export function chatPushEnv(app: AppState): ReturnType<typeof bouncer.zulipEnv> {
  return bouncer.zulipEnv(app);
}

/// The first admin's credentials.
export interface AdminKeys {
  apiKey: string;
  session: string;
}

export async function configureGoogle(app: AppState, clientId: string, clientSecret: string): Promise<void> {
  const google = { client_id: clientId, client_secret: new Secret(clientSecret) };
  await identityConfigureGoogle(app, google);
  await reconfigure(app);
}

/// Turns Google sign-in off; nothing happens when it is off.
export async function disableGoogle(app: AppState): Promise<void> {
  await identityConfigureGoogle(app, undefined);
  await reconfigure(app);
}

/// Points sign-in at `url` when the stored public URL is another one, as after the server's address changed.
export async function followPublicUrl(app: AppState, url: string): Promise<void> {
  const stored = await settings.get(app.db().sql, PUBLIC_URL_SETTING, string());
  if (moved(stored, url)) {
    await setPublicUrl(app, url);
  }
}

/// Whether the stored public URL differs from `current`, trailing slashes aside.
export function moved(stored: string | undefined, current: string): boolean {
  return stored === undefined || trimSlashes(stored) !== trimSlashes(current);
}

function trimSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

/// Creates the first admin with every bundled account, then a session and an API key for them.
/// The caller lowercases `email`. A person who already has it is reused, so the step can be retried with it.
export async function createAdmin(app: AppState, name: string, email: string, password: string): Promise<AdminKeys> {
  let id = await earlierAdmin(app, email, password);
  if (id === undefined) {
    const person = await createPerson(app, {
      name,
      email,
      password: new Secret(password),
      password_kind: "permanent",
      roles: [ADMIN],
      title: undefined,
      department: undefined,
      department_id: undefined,
      team_ids: [],
      manager_id: undefined,
    });
    id = person.id;
  }
  const session = await createSession(app, id);
  const key = await createApiKey(app, id, "setup", [ADMIN]);
  return { apiKey: key.token, session };
}

/// The person an earlier try at the admin step made with `email`, now with `password` and the admin role.
/// That try failed after creating them, on the session, the key or the completion write.
/// `undefined` when no one has the email, and always once setup is complete.
async function earlierAdmin(app: AppState, email: string, password: string): Promise<string | undefined> {
  const sql = app.db().sql;
  if ((await settings.get<unknown>(sql, SETUP_COMPLETE)) === true) return undefined;
  let rows: { id: string }[];
  try {
    rows = await sql.unsafe<{ id: string }[]>("SELECT id::text AS id FROM omz.people WHERE lower(email) = $1", [email]);
  } catch (error) {
    throw OmzError.from(error);
  }
  const id = rows[0]?.id;
  if (id === undefined) return undefined;
  const keycloak = await Keycloak.new(app);
  await keycloak.setPassword(id, new Secret(password));
  await keycloak.grantRoles(id, [ADMIN]);
  return id;
}
