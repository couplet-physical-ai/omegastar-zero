// Sets a server up for `tests/e2e/passkey/run.sh`, with no wizard.
// It attaches the database the server config names,
// and signs in at `OMZ_E2E_PUBLIC_URL` in a Keycloak realm of its own (`OMZ_E2E_REALM`).
// Then it creates the first admin (`OMZ_E2E_ADMIN_EMAIL`, `OMZ_E2E_ADMIN_PASSWORD`) and marks setup complete.
//
// `bun tests/e2e/passkey/setup.ts <server.toml>`
import { AppState, Config, Db, SETUP_COMPLETE, Secret, settings } from "../../../server/src/core/index.ts";
import {
  Enabled,
  Keycloak,
  PasswordKind,
  REALM_SETTING,
  authenticator,
  bootstrap,
  setPublicUrl,
  spec as identity,
} from "../../../server/src/modules/identity/index.ts";
import { spec as notify } from "../../../server/src/modules/notify/index.ts";

function variable(name: string): string {
  const value = process.env[name];
  if (value === undefined) throw new Error(`${name}: environment variable not found`);
  return value;
}

const path = process.argv[2];
if (path === undefined) throw new Error("usage: setup.ts <server.toml>");
const config = Config.load(path);
if (config.databaseUrl === undefined) throw new Error("the server config has no database_url");
const state = AppState.new(config, [identity(), notify()], authenticator());
const db = await Db.connect(config.databaseUrl.expose());
await state.attachDb(db);
const pool = state.db().pool();
await settings.set(pool, REALM_SETTING, variable("OMZ_E2E_REALM"));
await setPublicUrl(state, variable("OMZ_E2E_PUBLIC_URL"));
await bootstrap(state);
const kc = await Keycloak.new(state);
const admin = await kc.createUser({
  email: variable("OMZ_E2E_ADMIN_EMAIL"),
  firstName: "Grace",
  lastName: "Admin",
  password: new Secret(variable("OMZ_E2E_ADMIN_PASSWORD")),
  temporaryPassword: PasswordKind.Permanent,
  enabled: Enabled.Yes,
  attributes: {},
});
await kc.grantRoles(admin, ["admin"]);
await settings.set(pool, SETUP_COMPLETE, true);
await pool.end({ timeout: 5 });
process.exit(0);
