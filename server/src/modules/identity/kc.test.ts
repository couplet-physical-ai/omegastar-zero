import { afterAll, describe, expect, test } from "bun:test";
import { type AppState, Config, newId, NIL_UUID, OmzError, parseJson, Secret, uuidFromU128 } from "../../core/index.ts";
import { testState } from "../../core/testing.ts";
import {
  applyPatch,
  type KcGroup,
  KcUser,
  Keycloak,
  type UserPatch,
  idFromLocation,
  join,
  statusError,
} from "./kc.ts";
import { jsonInteger } from "./credentials.ts";

const TEAMS = uuidFromU128(1n);
const DEPARTMENTS = uuidFromU128(2n);
const PLATFORM = uuidFromU128(3n);

const servers: { stop(force?: boolean): unknown }[] = [];
afterAll(() => {
  for (const server of servers) server.stop(true);
});

function readInteger(kind: "u64" | "i64", text: string) {
  return jsonInteger(kind).safeParse(parseJson(text));
}

function json(value: unknown): Response {
  return Response.json(value);
}

function answer(code: number): Response {
  return new Response(null, { status: code });
}

function kcGroup(id: string, name: string, path: string, parent_id: string | null): KcGroup {
  return { id, name, path, parent_id };
}

/// A Keycloak that issues a token valid for `lifetime` seconds, counting token requests.
function fakeKeycloak(lifetime: number, tokens: { count: number }): AppState {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url);
      const method = request.method;
      if (pathname === "/kc/realms/r/protocol/openid-connect/token" && method === "POST") {
        tokens.count += 1;
        return json({ access_token: "tok-secret-123", expires_in: lifetime });
      }
      let m = /^\/kc\/admin\/realms\/r\/users\/([^/]+)$/.exec(pathname);
      if (m) {
        if (method === "GET") return answer(401);
        if (method === "DELETE") return answer(m[1] === PLATFORM ? 204 : 404);
        return answer(405);
      }
      if (/^\/kc\/admin\/realms\/r\/[^/]+\/[^/]+\/role-mappings\/realm$/.test(pathname) && method === "GET") {
        return answer(404);
      }
      if (pathname === "/kc/admin/realms/r/groups" && method === "GET") {
        return json([
          { id: TEAMS, name: "teams", path: "/teams", subGroupCount: 1 },
          { id: DEPARTMENTS, name: "departments", path: "/departments", subGroupCount: 0 },
        ]);
      }
      m = /^\/kc\/admin\/realms\/r\/roles\/([^/]+)\/users$/.exec(pathname);
      if (m && method === "GET") {
        if (decodeURIComponent(m[1] ?? "") === "connections:admin") {
          return json([{ id: PLATFORM, email: "mara@example.com", firstName: "Mara", enabled: true }]);
        }
        return answer(404);
      }
      m = /^\/kc\/admin\/realms\/r\/groups\/([^/]+)\/children$/.exec(pathname);
      if (m && method === "GET") {
        if (m[1] === TEAMS) {
          return json([{ id: PLATFORM, name: "platform", path: "/teams/platform", subGroupCount: 0 }]);
        }
        return answer(500);
      }
      return answer(404);
    },
  });
  servers.push(server);
  const config = Config.default();
  config.keycloak = { url: `http://127.0.0.1:${server.port}/kc` };
  return testState([], { config });
}

function caught(run: () => unknown): OmzError {
  try {
    run();
  } catch (error) {
    if (error instanceof OmzError) return error;
    throw error;
  }
  throw new Error("expected an error");
}

async function rejected(promise: Promise<unknown>): Promise<OmzError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof OmzError) return error;
    throw error;
  }
  throw new Error("expected an error");
}

describe("kc", () => {
  test("admin_tokens_are_reused_until_keycloak_refuses_them", async () => {
    const tokens = { count: 0 };
    const state = fakeKeycloak(300, tokens);
    const kc = await Keycloak.service(state, "r", "s");
    await Keycloak.service(state, "r", "s");
    expect(tokens.count).toBe(1);
    const debug = Bun.inspect(kc);
    expect(debug).not.toContain("tok-secret");
    expect(debug).toContain('realm: "r"');
    expect(String(kc)).not.toContain("tok-secret");
    const error = await rejected(kc.getUser(NIL_UUID));
    expect(error.kind).toBe("domain");
    expect(error.status()).toBe(502);
    await Keycloak.service(state, "r", "s");
    expect(tokens.count).toBe(2); // a refused token is fetched again
  });

  test("unknown_users_and_groups_are_named_in_not_found", async () => {
    const state = fakeKeycloak(300, { count: 0 });
    const kc = await Keycloak.service(state, "r", "s");
    const user = await rejected(kc.userRoles(NIL_UUID));
    expect([user.kind, user.what]).toEqual(["not_found", "user"]);
    const group = await rejected(kc.groupRoles(NIL_UUID));
    expect([group.kind, group.what]).toEqual(["not_found", "group"]);
  });

  test("deleting_a_user_names_a_missing_one", async () => {
    const state = fakeKeycloak(300, { count: 0 });
    const kc = await Keycloak.service(state, "r", "s");
    await kc.deleteUser(PLATFORM);
    const error = await rejected(kc.deleteUser(NIL_UUID));
    expect([error.kind, error.what]).toEqual(["not_found", "user"]);
  });

  test("tokens_close_to_expiry_are_not_reused", async () => {
    const tokens = { count: 0 };
    const state = fakeKeycloak(30, tokens);
    await Keycloak.service(state, "r", "s");
    await Keycloak.service(state, "r", "s");
    expect(tokens.count).toBe(2);
  });

  test("groups_are_listed_with_children_and_leaves_are_not_asked", async () => {
    const state = fakeKeycloak(300, { count: 0 });
    const kc = await Keycloak.service(state, "r", "s");
    expect(await kc.listGroups()).toEqual([
      kcGroup(DEPARTMENTS, "departments", "/departments", null),
      kcGroup(TEAMS, "teams", "/teams", null),
      kcGroup(PLATFORM, "platform", "/teams/platform", TEAMS),
    ]);
  });

  test("role_holders_are_listed_by_role_name", async () => {
    const state = fakeKeycloak(300, { count: 0 });
    const kc = await Keycloak.service(state, "r", "s");
    const holders = await kc.roleUsers("connections:admin");
    expect(holders.map((u) => [u.id, u.email])).toEqual([[PLATFORM, "mara@example.com"]]);
    const error = await rejected(kc.roleUsers("nobody"));
    expect([error.kind, error.what]).toEqual(["not_found", "role"]);
  });

  test("location_gives_the_created_id", () => {
    const id = newId();
    expect(idFromLocation(`http://kc/admin/realms/omz/users/${id}`)).toBe(id);
    for (const bad of [undefined, "http://kc/admin/realms/omz/users/", "x"]) {
      const error = caught(() => idFromLocation(bad));
      expect([error.kind, error.code]).toEqual(["domain", "keycloak_error"]);
    }
  });

  test("urls_encode_each_part_as_one_segment", () => {
    const base = new URL("http://127.0.0.1:8180/kc/?x=1");
    const url = join(base, ["admin", "realms"], ["omz"], ["roles", "people:read", "a/b"]);
    // EDGE: `encodeURIComponent` also encodes `:` (rust-url's path-segment set kept it); Keycloak decodes both.
    expect(url.href).toBe("http://127.0.0.1:8180/kc/admin/realms/omz/roles/people%3Aread/a%2Fb");
    const root = new URL("http://127.0.0.1:8180");
    expect(join(root, ["realms"], [], []).href).toBe("http://127.0.0.1:8180/realms");
    const opaque = new URL("mailto:a@example.com");
    expect(() => join(opaque, ["x"], [], [])).toThrow(OmzError);
  });

  // Security: no segment can leave its place in the path, reach another admin endpoint or add a query or fragment.
  test("url_segments_cannot_change_the_target_path", () => {
    const base = new URL("http://127.0.0.1:8180/kc");
    const users = (id: string): string => join(base, ["admin", "realms"], ["omz"], ["users", id]).href;
    const prefix = "http://127.0.0.1:8180/kc/admin/realms/omz/users";
    expect(users("..")).toBe(prefix);
    expect(users(".")).toBe(prefix);
    expect(join(base, ["admin", "realms"], [".."], ["..", "..", "master"]).href).toBe(
      "http://127.0.0.1:8180/kc/admin/realms/master",
    );
    expect(users("../../master/users")).toBe(`${prefix}/..%2F..%2Fmaster%2Fusers`);
    expect(users("a/b")).toBe(`${prefix}/a%2Fb`);
    expect(users("x?max=1")).toBe(`${prefix}/x%3Fmax%3D1`);
    expect(users("x#frag")).toBe(`${prefix}/x%23frag`);
    expect(users("%2e%2e")).toBe(`${prefix}/%252e%252e`);
    expect(users("..\\..")).toBe(`${prefix}/..%5C..`);
    expect(users("a\tb\nc")).toBe(`${prefix}/a%09b%0Ac`);
    for (const id of ["..", ".", "a/b", "x?max=1", "x#frag", "%2e%2e", "..\\..", "\ud800"]) {
      const url = new URL(users(id));
      expect([url.search, url.hash]).toEqual(["", ""]);
      expect(url.pathname.startsWith("/kc/admin/realms/omz/users")).toBe(true);
      expect(url.pathname.slice("/kc/admin/realms/omz/users".length).split("/").length).toBeLessThanOrEqual(2);
    }
  });

  test("keycloak_statuses_map_to_api_errors", () => {
    const missing = statusError(404, "user", "");
    expect([missing.kind, missing.what]).toEqual(["not_found", "user"]);
    const conflict = statusError(409, "group", "");
    expect([conflict.kind, conflict.code]).toEqual(["conflict", "already_exists"]);
    const refused = statusError(400, "user", '{"errorMessage":"Password policy not met"}');
    expect([refused.kind, refused.message]).toEqual(["bad_request", "Password policy not met"]);
    const html = statusError(400, "user", "<html>");
    expect([html.kind, html.message]).toEqual(["bad_request", "invalid user"]);
  });

  test("keycloak_profile_refusals_name_the_request_field_in_plain_words", () => {
    // One attribute, as Keycloak 26 answers it.
    const one = statusError(400, "user", '{"field":"firstName","errorMessage":"error-person-name-invalid-character","params":["firstName"]}');
    const plain = 'A name may not contain any of these characters: < > & " $ % ! # ? § ; * ~ / \\ | ^ = [ ] { } ( )';
    expect([one.status(), one.code, one.fields]).toEqual([400, "rejected", { name: plain }]);
    // Several attributes: first and last name are both the name field.
    const both = statusError(
      400,
      "user",
      '{"errors":[{"field":"lastName","errorMessage":"error-person-name-invalid-character","params":["lastName"]},' +
        '{"field":"firstName","errorMessage":"error-person-name-invalid-character","params":["firstName"]},' +
        '{"field":"email","errorMessage":"error-invalid-email","params":["email"]}]}',
    );
    expect([both.status(), both.code, both.fields]).toEqual([400, "rejected", { email: "Enter a valid email address", name: plain }]);
    // An unknown key keeps Keycloak's text, still on its field.
    const other = statusError(400, "user", '{"field":"title","errorMessage":"error-something-new","params":[]}');
    expect([other.code, other.fields]).toEqual(["rejected", { title: "error-something-new" }]);
  });

  test("failed_sign_ins_are_unauthorized_and_the_rest_bad_gateway", () => {
    const grant = '{"error":"invalid_grant","error_description":"Invalid user credentials"}';
    for (const status of [400, 401]) {
      const login = statusError(status, "token", grant);
      expect([login.kind, login.status(), login.code, login.message]).toEqual([
        "domain",
        401,
        "invalid_credentials",
        "Invalid user credentials",
      ]);
    }
    const rejectedUser = statusError(400, "user", grant);
    expect([rejectedUser.kind, rejectedUser.code]).toEqual(["bad_request", "rejected"]);
    const cases: [number, string, string][] = [
      [401, "user", ""],
      [403, "user", ""],
      [500, "token", ""],
      [401, "token", '{"error":"invalid_client"}'],
      [400, "token", '{"error":"invalid_scope"}'],
      [400, "token", '{"error":7}'],
    ];
    for (const [status, what, body] of cases) {
      const error = statusError(status, what, body);
      expect([error.kind, error.status(), error.code], `${status} ${what} ${body}`).toEqual([
        "domain",
        502,
        "keycloak_error",
      ]);
    }
    for (const status of [502, 503, 504]) {
      const error = statusError(status, "user", "");
      expect([error.kind, error.status(), error.code], `${status}`).toEqual(["domain", 503, "service_starting"]);
    }
  });

  test("patches_set_fields_and_merge_attributes", () => {
    const rep: Record<string, unknown> = {
      email: "a@example.com",
      firstName: "Ada",
      attributes: { title: ["Engineer"], phone: ["1"], keep: ["x"] },
    };
    const patch: UserPatch = {
      firstName: "Grace",
      lastName: "Hopper",
      attributes: { title: ["Admiral"], phone: [], new: ["y"] },
    };
    applyPatch(rep, patch);
    expect(rep).toEqual({
      email: "a@example.com",
      firstName: "Grace",
      lastName: "Hopper",
      attributes: { title: ["Admiral"], keep: ["x"], new: ["y"] },
    });
  });

  test("patches_create_missing_attributes", () => {
    for (const start of [{}, { attributes: null }]) {
      const rep: Record<string, unknown> = { ...start };
      applyPatch(rep, { email: "b@example.com", attributes: { a: ["1"] } });
      expect(rep).toEqual({ email: "b@example.com", username: "b@example.com", attributes: { a: ["1"] } });
    }
  });

  test("display_name_falls_back_to_email", () => {
    const user = KcUser.decode({ id: newId(), email: "a@example.com", firstName: "Ada", lastName: "" });
    expect(user.displayName()).toBe("Ada");
    user.lastName = "Lovelace";
    expect(user.displayName()).toBe("Ada Lovelace");
    user.firstName = "";
    user.lastName = "";
    expect(user.displayName()).toBe("a@example.com");
    expect(user.enabled).toBe(false); // a missing flag reads as disabled
  });

  // Not in the Rust suite: serde's integer fields refuse floats such as `1.0`, and values read from Keycloak
  // go back with serde_json's number text.
  test("integer_fields_refuse_floats_as_serde_does", async () => {
    const puts: string[] = [];
    let lifetime = "300.0";
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === "/kc/realms/f/protocol/openid-connect/token") {
          const body = `{"access_token":"tok","expires_in":${lifetime}}`;
          return new Response(body, { headers: { "content-type": "application/json" } });
        }
        if (pathname === "/kc/admin/realms/f/groups") {
          return new Response('[{"id":"' + TEAMS + '","name":"teams","subGroupCount":1.0}]');
        }
        if (pathname === `/kc/admin/realms/f/users/${PLATFORM}`) {
          if (request.method === "PUT") {
            puts.push(await request.text());
            return new Response(null, { status: 204 });
          }
          return new Response(`{"id":"${PLATFORM}","weight":1.0,"big":18446744073709551615,"enabled":true,"zeta":1.5}`);
        }
        return new Response(null, { status: 404 });
      },
    });
    servers.push(server);
    const config = Config.default();
    config.keycloak = { url: `http://127.0.0.1:${server.port}/kc` };
    const state = testState([], { config });
    const refused = await rejected(Keycloak.service(state, "f", "s"));
    expect([refused.kind, refused.status()]).toEqual(["upstream", 502]);
    lifetime = "300";
    const kc = await Keycloak.service(state, "f", "s");
    const groups = await rejected(kc.listGroups());
    expect([groups.kind, groups.status()]).toEqual(["upstream", 502]);
    await kc.setEnabled(PLATFORM, "No");
    expect(puts).toEqual([
      `{"big":18446744073709551615,"enabled":false,"id":"${PLATFORM}","weight":1.0,"zeta":1.5}`,
    ]);
    expect(readInteger("u64", "7").data).toBe(7);
    expect(readInteger("u64", "18446744073709551615").data).toBe(Number(18446744073709551615n));
    expect(readInteger("i64", "-9223372036854775808").data).toBe(Number(-9223372036854775808n));
    for (const [kind, text] of [
      ["u64", "7.0"],
      ["u64", "7.5"],
      ["u64", "-1"],
      ["u64", "18446744073709551616"],
      ["i64", "9223372036854775808"],
      ["i64", "-0"],
      ["u64", "null"],
      ["u64", '"7"'],
    ] as const) {
      expect([kind, text, readInteger(kind, text).success]).toEqual([kind, text, false]);
    }
    expect(readInteger("i64", "-1").data).toBe(-1);
  });
});

test("a_signal_aborts_the_clients_requests", async () => {
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      calls += 1;
      if (new URL(request.url).pathname.endsWith("/token")) {
        return Response.json({ access_token: "t", expires_in: 300 });
      }
      await Bun.sleep(5_000);
      return Response.json({ id: "00000000-0000-0000-0000-000000000001" });
    },
  });
  try {
    const config = Config.default();
    config.keycloak = { url: `http://127.0.0.1:${server.port}`, adminUser: "admin", adminPassword: new Secret("pw") };
    const state = testState([], { config });
    const controller = new AbortController();
    const kc = await Keycloak.master(state, "r-signal", { signal: controller.signal });
    const pending = kc.getUser("00000000-0000-0000-0000-000000000001");
    setTimeout(() => controller.abort(), 50);
    const started = performance.now();
    await expect(pending).rejects.toBeInstanceOf(OmzError);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(calls).toBe(2);
  } finally {
    server.stop(true);
  }
});

/// A Keycloak whose group tree is `children`, the top level under `root`.
/// Each group lists its children, or answers with the status `failing` gives it after that many milliseconds.
/// Children requests wait until `together` of them are open at once, two seconds at most.
/// `most()` is the most that were open at once.
function groupTree(
  children: Record<string, { id: string; name: string; path: string; subGroupCount: number }[]>,
  failing: Record<string, [status: number, delay: number]>,
  together: number,
) {
  let open = 0;
  let most = 0;
  const { promise: gathered, resolve: gather } = Promise.withResolvers<void>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/token")) return json({ access_token: "t", expires_in: 300 });
      const parent = /\/groups\/([^/]+)\/children$/.exec(pathname)?.[1] ?? "root";
      if (parent !== "root") {
        open += 1;
        most = Math.max(most, open);
        if (open >= together) gather();
        await Promise.race([gathered, Bun.sleep(2000)]);
        open -= 1;
      }
      const failure = failing[parent];
      if (failure !== undefined) {
        await Bun.sleep(failure[1]);
        return answer(failure[0]);
      }
      return json(children[parent] ?? []);
    },
  });
  servers.push(server);
  const config = Config.default();
  config.keycloak = { url: `http://127.0.0.1:${server.port}`, adminUser: "admin", adminPassword: new Secret("pw") };
  return { state: testState([], { config }), most: () => most };
}

const RESEARCH = uuidFromU128(4n);
const TREE = {
  root: [
    { id: TEAMS, name: "teams", path: "/teams", subGroupCount: 1 },
    { id: DEPARTMENTS, name: "departments", path: "/departments", subGroupCount: 1 },
  ],
  [TEAMS]: [{ id: PLATFORM, name: "platform", path: "/teams/platform", subGroupCount: 0 }],
  [DEPARTMENTS]: [{ id: RESEARCH, name: "research", path: "/departments/research", subGroupCount: 0 }],
};

test("the_children_of_every_group_are_asked_for_at_once", async () => {
  const tree = groupTree(TREE, {}, 2);
  const kc = await Keycloak.master(tree.state, "r-tree");
  expect(await kc.listGroups()).toEqual([
    kcGroup(DEPARTMENTS, "departments", "/departments", null),
    kcGroup(RESEARCH, "research", "/departments/research", DEPARTMENTS),
    kcGroup(TEAMS, "teams", "/teams", null),
    kcGroup(PLATFORM, "platform", "/teams/platform", TEAMS),
  ]);
  expect(tree.most()).toBe(2);
});

test("a_failed_group_walk_fails_as_the_walk_one_group_at_a_time_did", async () => {
  // That walk asked for the last group's children first: the departments' failure wins over the teams' faster one.
  let tree = groupTree(TREE, { [TEAMS]: [500, 0], [DEPARTMENTS]: [404, 50] }, 1);
  let error = await rejected((await Keycloak.master(tree.state, "r-tree")).listGroups());
  expect([error.kind, error.what]).toEqual(["not_found", "group"]);
  // It went down the departments before it came to the teams.
  const nested = {
    ...TREE,
    [DEPARTMENTS]: [{ id: RESEARCH, name: "research", path: "/departments/research", subGroupCount: 1 }],
  };
  tree = groupTree(nested, { [TEAMS]: [500, 0], [RESEARCH]: [404, 50] }, 1);
  error = await rejected((await Keycloak.master(tree.state, "r-tree")).listGroups());
  expect([error.kind, error.what]).toEqual(["not_found", "group"]);
});
