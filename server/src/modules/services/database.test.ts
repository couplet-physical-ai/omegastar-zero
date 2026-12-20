// These tests check `serverUrl` against sqlx's `to_url_lossy` shape and exercise a provisioning round trip.
// PostgreSQL-backed cases skip when `OMZ_TEST_DATABASE_URL` is unset.
// The full database-level suite is separate.

import { describe, expect, test } from "bun:test";
import postgres from "postgres";

import { spec as testSpec, TempDb, testState } from "../../core/testing.ts";
import { type AppState, parsePgUrl, type PgSystem } from "../../core/index.ts";
import {
  Access,
  caFile,
  provision,
  purge,
  roleName,
  serverUrl,
  serviceUrl,
  tlsParams,
  withRootCert,
} from "./database.ts";
import { EngineTls } from "./engines.ts";
import { MIGRATOR } from "./migrations/index.ts";

function pairs(url: URL): [string, string][] {
  return [...url.searchParams.entries()];
}

function query(url: URL): string | null {
  return url.search === "" ? null : url.search.slice(1);
}

describe("database", () => {
  test("role_names_tell_databases_apart", () => {
    const one = roleName("hello", "omz");
    expect(one.startsWith("omz_svc_hello_")).toBe(true);
    expect(one.length).toBe("omz_svc_hello_".length + 6);
    expect(one).toBe(roleName("hello", "omz"));
    expect(one).not.toBe(roleName("hello", "omz_demo"));
  });

  test("own_access_swaps_the_credentials_and_takes_the_drivers_tls", () => {
    const server = new URL(
      "postgres://omz:pw@db.example.com:5432/omz?statement-cache-capacity=100&sslmode=prefer&application_name=omz&options=-c%20search_path%3Domz",
    );
    const own = Access.Own("omz_svc_hello_abc123");
    let tls = tlsParams("hello", "libpq", EngineTls.NoVerify);
    let url = serviceUrl(server, "hello", own, "s3cret", tls);
    expect(url?.href).toBe("postgres://omz_svc_hello_abc123:s3cret@db.example.com:5432/omz?sslmode=require");
    tls = tlsParams("hello", "node-postgres", EngineTls.NoVerify);
    url = serviceUrl(server, "hello", own, "s3cret", tls);
    expect(url === null ? undefined : query(url)).toBe("sslmode=no-verify");
  });

  test("a_checked_certificate_comes_from_the_services_own_file", () => {
    const checked = EngineTls.Verify("-----BEGIN CERTIFICATE-----", true);
    expect(caFile("hello")).toBe("/tmp/omz-hello-database-ca.pem");
    expect(tlsParams("hello", "libpq", checked)).toEqual([
      ["sslmode", "verify-full"],
      ["sslrootcert", "/tmp/omz-hello-database-ca.pem"],
    ]);
    expect(tlsParams("hello", "node-postgres", checked)).toEqual([
      ["sslmode", "verify-full"],
      ["sslrootcert", "/tmp/omz-hello-database-ca.pem"],
    ]);
    expect(tlsParams("hello", "libpq", EngineTls.Off)).toEqual([["sslmode", "disable"]]);
  });

  test("a_unit_url_names_the_certificate_the_server_wrote_and_keeps_the_rest", () => {
    const server = new URL("postgres://omz:p%40ss@db.example.com:5432/omz?sslmode=verify-ca");
    const tls = tlsParams("hello", "node-postgres", EngineTls.Verify("PEM", false));
    const url = (serviceUrl(server, "hello", Access.Shared, "unused", tls) as URL).toString();
    expect(withRootCert(url, "/srv/lib/hello/database-ca.pem")).toBe(
      "postgres://omz:p%40ss@db.example.com:5432/omz?uselibpqcompat=true&sslmode=verify-ca" +
        "&sslrootcert=%2Fsrv%2Flib%2Fhello%2Fdatabase-ca.pem&options=-c+search_path%3Dhello",
    );
    const plain = (serviceUrl(server, "hello", Access.Shared, "unused", [["sslmode", "require"]]) as URL).toString();
    expect(withRootCert(plain, "/srv/lib/hello/database-ca.pem")).toBe(plain);
  });

  test("shared_access_sets_the_search_path", () => {
    const server = new URL("postgres://omz:pw@db.example.com:5432/omz?sslmode=prefer&statement-cache-capacity=100");
    let url = serviceUrl(server, "hello", Access.Shared, "unused", []) as URL;
    expect(url.username).toBe("omz");
    expect(url.password).toBe("pw");
    expect(pairs(url)).toEqual([["options", "-c search_path=hello"]]);
    const tls: [string, string][] = [["sslmode", "require"]];
    url = serviceUrl(server, "hello", Access.Shared, "unused", tls) as URL;
    expect(query(url)).toBe("sslmode=require&options=-c+search_path%3Dhello");
    const bare = new URL("postgres://omz:pw@db.example.com/omz?sslmode=verify-full");
    const own = Access.Own("r");
    expect(query(serviceUrl(bare, "hello", own, "p", []) as URL)).toBeNull();
    const socket = new URL("postgres:omz");
    expect(serviceUrl(socket, "hello", own, "p", [])).toBeNull();
  });

  test("the server url is sqlx's to_url_lossy of the pool's options", () => {
    const bare: PgSystem = {
      username: () => "omz",
      homeDir: () => undefined,
      exists: () => false,
      readPgpass: () => undefined,
    };
    const of = (url: string): string => {
      const options = parsePgUrl(url, () => undefined, bare);
      return serverUrl({ db: () => ({ connectOptions: () => structuredClone(options) }) } as unknown as AppState).href;
    };
    expect(of("postgres://omz:p%40ss%20w@db.example.com:6432/omz?sslmode=verify-full&sslrootcert=/etc/ca.pem")).toBe(
      "postgres://omz:p%40ss%20w@db.example.com:6432/omz?sslmode=verify-full&sslrootcert=file%3A+%2Fetc%2Fca.pem&statement-cache-capacity=100",
    );
    // An absent sslmode is sqlx's default `prefer`; an explicit `disable` stays `disable`.
    expect(of("postgres://omz@localhost:5432/omz")).toBe(
      "postgres://omz@localhost:5432/omz?sslmode=prefer&statement-cache-capacity=100",
    );
    expect(of("postgres://omz@localhost/omz?sslmode=disable&application_name=x&options=-c%20a%3Db")).toBe(
      "postgres://omz@localhost:5432/omz?sslmode=disable&statement-cache-capacity=100",
    );
    expect(of("postgres://omz@%2Fvar%2Frun%2Fpostgresql/omz?statement-cache-capacity=7")).toBe(
      "postgres://omz@%2Fvar%2Frun%2Fpostgresql:5432/omz?sslmode=prefer&statement-cache-capacity=7",
    );
    expect(of("postgres://omz@[::1]:5433/omz?hostaddr=127.0.0.1")).toBe(
      "postgres://omz@[::1]:5433/omz?hostaddr=127.0.0.1&sslmode=prefer&statement-cache-capacity=100",
    );
  });
});

describe("database provisioning", () => {
  test("a role and schema are made, reached and dropped, a quote in the password stays inside it", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const state = testState([{ ...testSpec("services", true), migrations: MIGRATOR }]);
    try {
      await state.attachDb(await temp.connect());
      await expect(provision(state, "Bad-Id", "x")).rejects.toThrow("Bad-Id is not a module id");
      const sql = state.db().pool();
      const [may] = await sql.unsafe(
        "SELECT rolsuper OR rolcreaterole AS may FROM pg_roles WHERE rolname = current_user",
      );
      const role = roleName("zzquote", temp.name);
      const access = await provision(state, "zzquote", "it's");
      expect(access).toEqual(may?.["may"] === true ? { kind: "own", role } : { kind: "shared" });
      expect(await provision(state, "zzquote", "it's")).toEqual(access);
      const url = serviceUrl(serverUrl(state), "zzquote", access, "it's", []) as URL;
      if (access.kind === "shared") expect(url.searchParams.get("options")).toBe("-c search_path=zzquote");
      const own = postgres(url.href, { max: 1, connect_timeout: 10, onnotice: () => {} });
      await own.unsafe("CREATE TABLE greetings (id int)");
      const [placed] = await own.unsafe(
        "SELECT table_schema::text AS s FROM information_schema.tables WHERE table_name = 'greetings'",
      );
      expect(placed?.["s"]).toBe("zzquote");
      await own.end({ timeout: 5 });
      await purge(state, "zzquote", access);
      const [left] = await sql.unsafe(
        "SELECT (SELECT count(*)::int FROM pg_roles WHERE rolname = $1) AS roles, " +
          "(SELECT count(*)::int FROM pg_namespace WHERE nspname = 'zzquote') AS schemas",
        [role],
      );
      expect([left?.["roles"], left?.["schemas"]]).toEqual([0, 0]);
    } finally {
      await state.dbIfAttached()?.close();
      await temp.drop();
    }
  });
});
