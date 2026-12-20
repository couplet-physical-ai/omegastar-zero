//! Invite links and secondary emails against a real Keycloak, through the server's own routes.
//! Runs when `OMZ_TEST_KEYCLOAK_URL` (such as `http://127.0.0.1:8180/kc`), `OMZ_TEST_KEYCLOAK_ADMIN_USER`,
//! `OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD` and `OMZ_TEST_DATABASE_URL` are set. It makes the realm
//! `dev-people-<pid>` (`dev-people-delete-<pid>` for deletion) and a database of its own, and removes both
//! at the end.

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import {
  type AppState,
  Config,
  errorResponse,
  OmzError,
  type OmzEnv,
  onError,
  Secret,
  settings,
} from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import {
  authenticator,
  bootstrap,
  invitePassword,
  Keycloak,
  REALM_SETTING,
  setPublicUrl,
  spec as identitySpec,
} from "../identity/index.ts";
import { spec } from "./index.ts";
import { type NewPerson, PasswordKind } from "./model.ts";
import { createPerson } from "./service.ts";

const PUBLIC = "https://work.example.com";
const ADMIN_PASSWORD = "correct horse battery staple";
const LIN_PASSWORD = "a fresh password 42";

function realm(kind: string): string {
  return `dev-people${kind}-${process.pid}`;
}

function config(): Config | undefined {
  const url = process.env["OMZ_TEST_KEYCLOAK_URL"];
  const adminUser = process.env["OMZ_TEST_KEYCLOAK_ADMIN_USER"];
  const adminPassword = process.env["OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD"];
  if (url === undefined || adminUser === undefined || adminPassword === undefined) return undefined;
  const kcConfig = Config.default();
  kcConfig.keycloak = { url, adminUser, adminPassword: new Secret(adminPassword) };
  return kcConfig;
}

async function dropRealm(state: AppState): Promise<void> {
  let kc: Keycloak;
  try {
    kc = await Keycloak.new(state);
  } catch {
    return;
  }
  const url = kc.url([]);
  await kc.send(kc.request("DELETE", url), "realm").catch(() => undefined);
}

type Router = Hono<OmzEnv>;

/// The identity and People routes behind the state's authenticator, as the Rust test's `app`.
function createRouter(state: AppState): Router {
  const router = new Hono<OmzEnv>();
  router.onError(onError);
  router.use("*", async (c, next) => {
    try {
      c.set("actor", await state.authenticator()(state, c.req.raw.headers));
    } catch (error) {
      return errorResponse(error, new URL(c.req.url).pathname);
    }
    await next();
  });
  router.route("/", identitySpec().routes(state));
  router.route("/", spec().routes(state));
  return router;
}

// biome-ignore lint/suspicious/noExplicitAny: test JSON is walked as serde_json::Value is.
type Value = any;

async function call(
  app: Router,
  method: string,
  uri: string,
  session: string | undefined,
  body: unknown,
): Promise<[number, Value]> {
  const headers = new Headers({ host: "work.example.com" });
  if (session !== undefined) headers.set("authorization", `Bearer ${session}`);
  let payload: string | null = null;
  if (body !== undefined) {
    headers.set("content-type", "application/json");
    payload = JSON.stringify(body);
  }
  const response = await app.request(uri, { method, headers, body: payload });
  const text = await response.text();
  let value: Value = null;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  return [response.status, value];
}

function login(app: Router, email: string, password: string): Promise<[number, Value]> {
  return call(app, "POST", "/api/auth/login", undefined, { email, password });
}

function code(answer: Value): string {
  const found = answer?.error?.code;
  return typeof found === "string" ? found : "";
}

function tokenOf(answer: Value): string {
  const url = (answer?.invite_link?.url ?? answer?.url) as string;
  expect(url.startsWith(`${PUBLIC}/join/`), url).toBe(true);
  return url.split("/").at(-1) ?? "";
}

interface Started {
  state: AppState;
  db: TempDb;
}

async function start(kind: string): Promise<Started | undefined> {
  const settingsConfig = config();
  if (settingsConfig === undefined) return undefined;
  const db = await TempDb.create();
  if (db === null) return undefined;
  const state = testState([identitySpec(), spec()], { config: settingsConfig, authenticator: authenticator() });
  await state.attachDb(await db.connect());
  await settings.set(state.db().sql, REALM_SETTING, realm(kind));
  await dropRealm(state);
  await bootstrap(state);
  await setPublicUrl(state, PUBLIC);
  return { state, db };
}

async function finish(started: Started): Promise<void> {
  await dropRealm(started.state);
  await started.state.db().close();
  await started.db.drop();
}

async function adminSession(state: AppState, app: Router): Promise<string> {
  const admin: NewPerson = {
    name: "Grace Admin",
    email: "grace@example.com",
    password: new Secret(ADMIN_PASSWORD),
    password_kind: PasswordKind.Permanent,
    roles: ["admin"],
    title: undefined,
    department: undefined,
    department_id: undefined,
    team_ids: [],
    manager_id: undefined,
  };
  await createPerson(state, admin);
  const [status, answer] = await login(app, "grace@example.com", ADMIN_PASSWORD);
  expect(status, JSON.stringify(answer)).toBe(200);
  return answer.session as string;
}

async function inviteAndJoin(app: Router, admin: string): Promise<[string, string]> {
  const body = {
    name: "Lin Example",
    email: "Lin@Example.com",
    roles: ["member"],
    invite: { expires_in_days: 3, email_editable: true },
  };
  let [status, created] = await call(app, "POST", "/api/v1/people", admin, body);
  expect(status, JSON.stringify(created)).toBe(201);
  expect(created.email).toBe("lin@example.com");
  expect(created.joined_at).toBeNull();
  expect(created.invite.state).toBe("open");
  expect(created.invite_link.email_editable).toBe(true);
  const lin = created.id as string;
  const token = tokenOf(created);
  const oneTime = invitePassword(token);
  [status] = await login(app, "lin@example.com", oneTime);
  expect(status, "Keycloak never holds the link's password").toBe(401);

  const open = { token };
  let view: Value;
  [status, view] = await call(app, "POST", "/api/v1/people/invites/open", undefined, open);
  expect(status, JSON.stringify(view)).toBe(200);
  expect(view.email).toBe("lin@example.com");
  expect(view.server).toBe("work.example.com");
  expect(view.invited_by).toBe("Grace Admin");
  expect(view.password).toBe(oneTime);

  const accept = "/api/v1/people/invites/accept";
  const wrong = { token, password: "guess" };
  [status] = await call(app, "POST", accept, undefined, wrong);
  expect(status).toBe(401);
  const first = { token, password: oneTime };
  let answer: Value;
  [status, answer] = await call(app, "POST", accept, undefined, first);
  expect(status, JSON.stringify(answer)).toBe(403);
  expect(code(answer)).toBe("password_change_required");
  const clashing = { token, password: oneTime, email: "grace@example.com", new_password: LIN_PASSWORD };
  [status, answer] = await call(app, "POST", accept, undefined, clashing);
  expect([status, code(answer)]).toEqual([409, "email_taken"]);
  const done = { token, password: oneTime, email: "lin@other.example", new_password: LIN_PASSWORD };
  [status, answer] = await call(app, "POST", accept, undefined, done);
  expect(status, JSON.stringify(answer)).toBe(200);
  expect(answer.user.id).toBe(lin);
  const session = answer.session as string;

  let again: Value;
  [status, again] = await call(app, "POST", "/api/v1/people/invites/open", undefined, open);
  expect([status, code(again)]).toEqual([410, "invite_used"]);
  [status, again] = await call(app, "POST", accept, undefined, done);
  expect([status, code(again)]).toEqual([410, "invite_used"]);
  const [, found] = await call(app, "GET", `/api/v1/people/${lin}`, admin, undefined);
  expect(found.email).toBe("lin@other.example");
  expect(typeof found.joined_at).toBe("string");
  expect(found.invite).toBeNull();
  [status] = await login(app, "lin@other.example", LIN_PASSWORD);
  expect(status).toBe(200);
  [status, answer] = await call(app, "POST", `/api/v1/people/${lin}/invite`, admin, undefined);
  expect([status, code(answer)]).toEqual([409, "already_joined"]);
  return [lin, session];
}

async function secondaryEmails(app: Router, admin: string, lin: string, session: string): Promise<void> {
  const path = `/api/v1/people/${lin}/emails`;
  const add = { email: " Lin.Alt@Example.com " };
  let [status, listed] = await call(app, "POST", path, session, add);
  expect(status, JSON.stringify(listed)).toBe(201);
  expect(listed.items).toEqual([
    { email: "lin@other.example", primary: true },
    { email: "lin.alt@example.com", primary: false },
  ]);
  let answer: Value;
  [status, answer] = await login(app, "LIN.ALT@example.com", LIN_PASSWORD);
  expect(status, `a secondary email signs in: ${JSON.stringify(answer)}`).toBe(200);
  expect(answer.user.id).toBe(lin);
  [status] = await login(app, "lin.alt@example.com", "wrong password");
  expect(status).toBe(401);

  [status, answer] = await call(app, "POST", path, session, add);
  expect([status, code(answer)]).toEqual([409, "email_taken"]);
  const graceEmails = "/api/v1/people/grace@example.com/emails";
  [status, answer] = await call(app, "POST", graceEmails, admin, { email: "lin.alt@example.com" });
  expect([status, code(answer)]).toEqual([409, "email_taken"]);
  [status, answer] = await call(app, "POST", path, session, { email: "grace@example.com" });
  expect([status, code(answer)]).toEqual([409, "email_taken"]);
  const clash = { name: "Clash", email: "lin.alt@example.com", password: "another one 99" };
  [status, answer] = await call(app, "POST", "/api/v1/people", admin, clash);
  expect([status, code(answer)]).toEqual([409, "email_taken"]);
  [status] = await call(app, "POST", graceEmails, session, { email: "someone@example.com" });
  expect(status, "members change only their own emails").toBe(403);

  const [, found] = await call(app, "GET", "/api/v1/people?q=lin.alt", admin, undefined);
  const ids = (found.items as Value[]).map((p) => p.id).filter((id) => typeof id === "string");
  expect(ids).toEqual([lin]);
  expect(found.items[0].secondary_emails).toEqual(["lin.alt@example.com"]);
}

async function primaryMoves(state: AppState, app: Router, lin: string, session: string): Promise<void> {
  const primary = `/api/v1/people/${lin}/emails/lin.alt@example.com/primary`;
  let [status, listed] = await call(app, "POST", primary, session, undefined);
  expect(status, JSON.stringify(listed)).toBe(200);
  expect(listed.items).toEqual([
    { email: "lin.alt@example.com", primary: true },
    { email: "lin@other.example", primary: false },
  ]);
  const user = await (await Keycloak.new(state)).getUser(lin);
  expect(user.email).toBe("lin.alt@example.com");
  expect(user.attributes["secondary_emails"]).toEqual(["lin@other.example"]);
  for (const email of ["lin.alt@example.com", "lin@other.example"]) {
    const [loginStatus, answer] = await login(app, email, LIN_PASSWORD);
    expect(loginStatus, `${email}: ${JSON.stringify(answer)}`).toBe(200);
  }
  const [, me] = await call(app, "GET", "/api/me", session, undefined);
  expect(me.email).toBe("lin.alt@example.com");

  const remove = (email: string) => `/api/v1/people/${lin}/emails/${email}`;
  let answer: Value;
  [status, answer] = await call(app, "DELETE", remove("lin.alt@example.com"), session, undefined);
  expect([status, code(answer)]).toEqual([409, "primary_email"]);
  [status, listed] = await call(app, "DELETE", remove("lin@other.example"), session, undefined);
  expect(status, JSON.stringify(listed)).toBe(200);
  expect(listed.items.length).toBe(1);
  [status] = await login(app, "lin@other.example", LIN_PASSWORD);
  expect(status, "a removed email no longer signs in, nor the old username").toBe(401);
  [status] = await call(app, "DELETE", remove("lin@other.example"), session, undefined);
  expect(status).toBe(404);
}

function rayInvitePath(query: string): string {
  return `/api/v1/people/ray@example.com/invite${query}`;
}

function inviteBody(token: string): { token: string } {
  return { token };
}

async function linkLifecycle(state: AppState, app: Router, admin: string): Promise<void> {
  const body = { name: "Ray Example", email: "ray@example.com" };
  let [status, created] = await call(app, "POST", "/api/v1/people", admin, body);
  expect(status, JSON.stringify(created)).toBe(201);
  expect(created.invite_link.email_editable).toBe(false);
  const first = tokenOf(created);
  const ray = created.id as string;
  let answer: Value;
  [status, answer] = await call(app, "POST", rayInvitePath("?expires_in_days=31"), admin, undefined);
  expect([status, code(answer)]).toEqual([400, "invalid_expiry"]);
  let issued: Value;
  [status, issued] = await call(app, "POST", rayInvitePath("?expires_in_days=14"), admin, undefined);
  expect(status, JSON.stringify(issued)).toBe(201);
  const second = tokenOf(issued);
  const opened = "/api/v1/people/invites/open";
  [status, answer] = await call(app, "POST", opened, undefined, inviteBody(first));
  expect([status, code(answer)]).toEqual([410, "invite_revoked"]);
  const oneTime = invitePassword(second);
  const locked = { token: second, password: oneTime, email: "ray@other.example", new_password: "x y z 123456" };
  [status, answer] = await call(app, "POST", "/api/v1/people/invites/accept", undefined, locked);
  expect([status, code(answer)]).toEqual([400, "email_locked"]);

  await state
    .db()
    .sql.unsafe(
      "UPDATE omz.people_invites SET expires_at = now() - interval '1 minute' WHERE used_at IS NULL AND revoked_at IS NULL",
    );
  [status, answer] = await call(app, "POST", opened, undefined, inviteBody(second));
  expect([status, code(answer)]).toEqual([410, "invite_expired"]);
  const [, found] = await call(app, "GET", `/api/v1/people/${ray}`, admin, undefined);
  expect(found.invite.state).toBe("expired");

  [status] = await call(app, "DELETE", rayInvitePath(""), admin, undefined);
  expect(status).toBe(204);
  [status] = await call(app, "DELETE", rayInvitePath(""), admin, undefined);
  expect(status).toBe(404);
  [status, answer] = await call(app, "POST", opened, undefined, inviteBody("not-a-token"));
  expect(status, JSON.stringify(answer)).toBe(404);
}

async function person(app: Router, admin: string, name: string, email: string, roles: string[]): Promise<string> {
  const body = { name, email, roles, password: LIN_PASSWORD };
  const [status, created] = await call(app, "POST", "/api/v1/people", admin, body);
  expect(status, JSON.stringify(created)).toBe(201);
  return created.id as string;
}

async function audited(state: AppState): Promise<void> {
  const pool = state.db().sql;
  const rows = await pool.unsafe(
    "SELECT DISTINCT action FROM omz.audit_log WHERE action LIKE 'people.%' ORDER BY action",
  );
  const actions = rows.map((row) => row["action"] as string);
  for (const action of [
    "people.email_add",
    "people.email_primary",
    "people.email_remove",
    "people.invite_accept",
    "people.invite_create",
    "people.invite_revoke",
  ]) {
    expect(actions.includes(action), `${action} in ${JSON.stringify(actions)}`).toBe(true);
  }
  const [leaks] = await pool.unsafe(
    "SELECT count(*) AS n FROM omz.audit_log WHERE data::text ILIKE '%password%' OR data::text ILIKE '%token%'",
  );
  expect(Number(leaks?.["n"])).toBe(0);
}

describe("live_tests", () => {
  test("invites_and_secondary_emails_against_keycloak", async () => {
    const started = await start("");
    if (started === undefined) {
      process.stderr.write("skipped: Keycloak or database settings are not set\n");
      return;
    }
    const { state } = started;
    try {
      const router = createRouter(state);
      const admin = await adminSession(state, router);
      const [lin, linSession] = await inviteAndJoin(router, admin);
      await secondaryEmails(router, admin, lin, linSession);
      await primaryMoves(state, router, lin, linSession);
      await linkLifecycle(state, router, admin);
      await audited(state);
    } finally {
      await finish(started);
    }
  }, 300_000);

  test("delete_removes_the_account_against_keycloak", async () => {
    const started = await start("-delete");
    if (started === undefined) {
      process.stderr.write("skipped: Keycloak or database settings are not set\n");
      return;
    }
    const { state } = started;
    try {
      const router = createRouter(state);
      const admin = await adminSession(state, router);
      const pool = state.db().sql;
      const [graceRow] = await pool.unsafe("SELECT id FROM omz.people WHERE email = 'grace@example.com'");
      const grace = graceRow?.["id"] as string;
      let [status, answer] = await call(router, "DELETE", `/api/v1/people/${grace}`, admin, undefined);
      expect([status, code(answer)], JSON.stringify(answer)).toEqual([409, "self"]);

      const hr = await person(router, admin, "Hana People", "hana@example.com", ["people:admin"]);
      const [hrStatus, hrLogin] = await login(router, "hana@example.com", LIN_PASSWORD);
      expect(hrStatus, JSON.stringify(hrLogin)).toBe(200);
      const hrSession = hrLogin.session as string;
      [status, answer] = await call(router, "DELETE", "/api/v1/people/grace@example.com", hrSession, undefined);
      expect([status, code(answer)], JSON.stringify(answer)).toEqual([409, "last_admin"]);

      const dee = await person(router, admin, "Dee Leaving", "dee@example.com", ["member"]);
      let listed: Value;
      [status, listed] = await call(router, "POST", `/api/v1/people/${dee}/emails`, admin, {
        email: "dee.alt@example.com",
      });
      expect(status, JSON.stringify(listed)).toBe(201);
      await pool.unsafe("UPDATE omz.people SET manager_id = $1 WHERE id = $2", [dee, hr]);
      [status] = await login(router, "dee@example.com", LIN_PASSWORD);
      expect(status).toBe(200);

      [status, answer] = await call(router, "DELETE", "/api/v1/people/DEE.ALT@example.com", hrSession, undefined);
      expect(status, JSON.stringify(answer)).toBe(204);
      const kc = await Keycloak.new(state);
      let missing: unknown;
      try {
        await kc.getUser(dee);
      } catch (error) {
        missing = error;
      }
      expect(missing instanceof OmzError && missing.kind === "not_found").toBe(true);
      expect(await kc.userByAlias("dee.alt@example.com")).toBeUndefined();
      [status] = await login(router, "dee@example.com", LIN_PASSWORD);
      expect(status).toBe(401);
      [status] = await call(router, "GET", `/api/v1/people/${dee}`, admin, undefined);
      expect(status).toBe(404);
      const [left] = await pool.unsafe(
        "SELECT (SELECT count(*) FROM omz.people_emails WHERE person_id = $1) " +
          "+ (SELECT count(*) FROM omz.people WHERE manager_id = $1) AS n",
        [dee],
      );
      expect(Number(left?.["n"])).toBe(0);
      const [entry] = await pool.unsafe(
        "SELECT actor_id, data, jsonb_typeof(data::jsonb) AS kind FROM omz.audit_log " +
          "WHERE action = 'people.delete' AND target = $1",
        [`person:${dee}`],
      );
      expect([entry?.["actor_id"], entry?.["data"], entry?.["kind"]]).toEqual([hr, null, "null"]);
    } finally {
      await finish(started);
    }
  }, 300_000);
});
