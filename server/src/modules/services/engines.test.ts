import { describe, expect, test } from "bun:test";

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type AppState, OmzError, parsePgUrl, type PgSystem, SocketAddr } from "../../core/index.ts";
import type { Endpoint } from "../../lib/runtime/index.ts";
import {
  cannotProvision,
  databaseName,
  type Engine,
  EngineDatabase,
  engineDatabaseNodePostgresUrl,
  engineOwnBackup,
  EngineTls,
  engineTlsCa,
  engineTlsDebug,
  engineTlsLibpq,
  engineTlsNodePostgres,
  engineTlsOf,
  find,
  httpAddr,
  missingPrivileges,
  notePass,
  databaseTls,
  type PgSslMode,
  problem,
  quoted,
  register,
  rootCertificate,
  ROLLOUT_WAIT,
  serve,
  sslModeOf,
  type Wire,
} from "./engines.ts";

class Fake implements Engine {
  constructor(
    readonly name: string,
    readonly n: number,
  ) {}
  id(): string {
    return this.name;
  }
  async stop(_state: AppState): Promise<void> {}
  async start(_state: AppState): Promise<void> {}
  async logs(_state: AppState, lines: number): Promise<string> {
    return `${this.name} ${this.n} ${lines}`;
  }
  toString(): string {
    return `Fake("${this.name}", ${this.n})`;
  }
}

const ONE = new Fake("enginetest_one", 1);
const AGAIN = new Fake("enginetest_one", 2);
const TWO = new Fake("enginetest_two", 3);

const PEM = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";

const joined = (pairs: [string, string][]): string => pairs.map(([key, value]) => `${key}=${value}`).join("&");

function found(id: string): string | null {
  const engine = find(id);
  return engine === null ? null : String(engine);
}

function missing(may: [boolean, boolean]): string {
  const lacks = missingPrivileges(may);
  if (lacks === null) throw new Error("nothing missing");
  return lacks;
}

const libpq = (tls: EngineTls): string => joined(engineTlsLibpq(tls, "/tmp/ca.pem"));
const system = (host: boolean): EngineTls => ({ kind: "verify", ca: null, host });
const own = (host: boolean): EngineTls => ({ kind: "verify", ca: PEM, host });
const certUrl = (query: string): URL => new URL(`postgres://db/omz?${query}`);

/** No `PG*` variables, no sockets, no `.pgpass`: the URL alone decides, as in the Rust tests' fixed options. */
const BARE: PgSystem = {
  username: () => "omz",
  homeDir: () => undefined,
  exists: () => false,
  readPgpass: () => undefined,
};

/** An `AppState` whose pool was opened with `url` and whose connection reports `ssl` in `pg_stat_ssl`. */
function fakeState(url: string, ssl: boolean, env: Record<string, string> = {}): AppState {
  const options = parsePgUrl(url, (name) => env[name], BARE);
  const pool = { unsafe: async () => [{ coalesce: ssl }] };
  const db = { pool: () => pool, sql: pool, connectOptions: () => structuredClone(options) };
  return { db: () => db } as unknown as AppState;
}

describe("engines", () => {
  test("engines_are_found_by_id_and_replaced_by_a_second_registration", () => {
    register(ONE);
    register(TWO);
    register(AGAIN);
    expect(find("enginetest_none")).toBeNull();
    expect(found("enginetest_one")).toBe('Fake("enginetest_one", 2)');
    expect(found("enginetest_two")).toBe('Fake("enginetest_two", 3)');
    expect(engineOwnBackup(TWO)).toBeNull();
  });

  test("the_url_swaps_database_and_credentials_and_keeps_only_tls", () => {
    const server = new URL("postgres://omz:pw@db.example.com:5433/omz?sslmode=require&application_name=x");
    const db = new EngineDatabase({
      name: databaseName("omz", "tasks"),
      role: "omz_svc_tasks_abc123",
      password: "s3 cret",
    });
    expect(db.url(server)?.href).toBe(
      "postgres://omz_svc_tasks_abc123:s3%20cret@db.example.com:5433/omz_tasks?sslmode=require",
    );
    const plain = new URL("postgres://omz@127.0.0.1/omz");
    expect(db.url(plain)?.href).toBe("postgres://omz_svc_tasks_abc123:s3%20cret@127.0.0.1/omz_tasks");
    expect(String(db)).not.toContain("s3 cret");
    expect(Bun.inspect(db)).not.toContain("s3 cret");
    expect(JSON.stringify(db)).not.toContain("s3 cret");
    // The server URL is left as it was.
    expect(server.href).toBe("postgres://omz:pw@db.example.com:5433/omz?sslmode=require&application_name=x");
  });

  test("engines_follow_libpq_on_tls", () => {
    const ca = PEM;
    const cases: [PgSslMode, Wire, string | null, EngineTls][] = [
      ["disable", "tls", null, EngineTls.Off],
      ["disable", "plain", ca, EngineTls.Off],
      ["allow", "plain", null, EngineTls.Off],
      ["prefer", "plain", null, EngineTls.Off],
      ["allow", "tls", null, EngineTls.NoVerify],
      ["prefer", "tls", null, EngineTls.NoVerify],
      ["prefer", "tls", ca, EngineTls.NoVerify],
      ["require", "tls", null, EngineTls.NoVerify],
      ["require", "tls", ca, { kind: "verify", ca, host: false }],
      ["verify-ca", "tls", ca, { kind: "verify", ca, host: false }],
      ["verify-ca", "tls", null, { kind: "verify", ca: null, host: false }],
      ["verify-full", "tls", ca, { kind: "verify", ca, host: true }],
      ["verify-full", "tls", null, { kind: "verify", ca: null, host: true }],
    ];
    for (const [mode, wire, caOf, expected] of cases) {
      expect([mode, wire, engineTlsOf(mode, wire, caOf)]).toEqual([mode, wire, expected]);
    }
  });

  test("node_postgres_gets_a_mode_it_does_not_verify_unless_the_server_does", () => {
    const file = "/tmp/ca.pem";
    const params = (tls: EngineTls) => joined(engineTlsNodePostgres(tls, file));
    expect(params(EngineTls.Off)).toBe("sslmode=disable");
    expect(params(EngineTls.NoVerify)).toBe("sslmode=no-verify");
    const systemRoots: EngineTls = { kind: "verify", ca: null, host: false };
    expect(params(systemRoots)).toBe("sslmode=verify-full");
    const full: EngineTls = { kind: "verify", ca: PEM, host: true };
    expect(params(full)).toBe("sslmode=verify-full&sslrootcert=/tmp/ca.pem");
    const chain: EngineTls = { kind: "verify", ca: PEM, host: false };
    expect(params(chain)).toBe("uselibpqcompat=true&sslmode=verify-ca&sslrootcert=/tmp/ca.pem");
    expect(engineTlsCa(chain)).toBe(PEM);
    expect(engineTlsCa(systemRoots)).toBeNull();
    expect(engineTlsCa(EngineTls.NoVerify)).toBeNull();
    expect(engineTlsCa(EngineTls.Off)).toBeNull();
    expect(engineTlsDebug(full)).toBe("Verify { ca: true, host: true }");
    expect(engineTlsDebug(EngineTls.Off)).toBe("Off");
    expect(engineTlsDebug(EngineTls.NoVerify)).toBe("NoVerify");
  });

  test("the_last_pass_of_an_engine_is_its_problem_until_one_works", () => {
    const db = new EngineDatabase({ name: "omz_zzpass", role: "omz_svc_zzpass_abc123", password: "pw" });
    expect(problem("zzpass")).toBeNull();
    expect(missingPrivileges([true, true])).toBeNull();
    notePass("zzpass", cannotProvision(db, missing([false, true])));
    notePass("zzother", cannotProvision(db, missing([true, false])));
    const kept = problem("zzpass");
    expect(kept?.code).toBe("engine_database_unavailable");
    expect(kept?.message).toBe(
      "the server's database user has no CREATEROLE, so it cannot create the role omz_svc_zzpass_abc123 and the database omz_zzpass",
    );
    expect(kept?.hint).toContain("ALTER ROLE");
    expect(problem("zzother")?.message).toContain("no CREATEDB,");
    notePass("zzpass");
    expect(problem("zzpass")).toBeNull();
    expect(problem("zzother")).not.toBeNull();
    const both = cannotProvision(db, missing([false, false])).body().error.message;
    expect(both).toContain("no CREATEROLE and CREATEDB,");
  });

  test("libpq_drivers_get_require_unless_the_server_checks_the_certificate", () => {
    expect(libpq(EngineTls.Off)).toBe("sslmode=disable");
    expect(libpq(EngineTls.NoVerify)).toBe("sslmode=require");
    expect(libpq(system(false))).toBe("sslmode=verify-ca");
    expect(libpq(system(true))).toBe("sslmode=verify-full");
    expect(libpq(own(false))).toBe("sslmode=verify-ca&sslrootcert=/tmp/ca.pem");
    expect(libpq(own(true))).toBe("sslmode=verify-full&sslrootcert=/tmp/ca.pem");
  });

  test("the_root_certificate_is_a_file_or_inline", () => {
    expect(rootCertificate(certUrl("sslmode=verify-full&sslrootcert=file%3A+%2Fetc%2Fca.pem"))).toEqual({
      kind: "file",
      path: "/etc/ca.pem",
    });
    const inline = certUrl(new URLSearchParams({ sslrootcert: PEM }).toString());
    expect(rootCertificate(inline)).toEqual({ kind: "inline", pem: PEM });
    expect(rootCertificate(certUrl("sslmode=prefer"))).toBeNull();
  });

  test("node_postgres_urls_carry_only_the_tls_parameters", () => {
    const db = new EngineDatabase({ name: "omz_tasks", role: "omz_svc_tasks_abc123", password: "pw" });
    const server = new URL("postgres://omz:x@127.0.0.1:5432/omz?sslmode=prefer&statement-cache-capacity=100");
    expect(db.nodePostgresUrl(server, EngineTls.NoVerify, "/ca")?.href).toBe(
      "postgres://omz_svc_tasks_abc123:pw@127.0.0.1:5432/omz_tasks?sslmode=no-verify",
    );
  });

  test("the_http_port_is_where_a_service_answers", () => {
    const addr = SocketAddr.parse("10.43.0.9:17500");
    const other: Endpoint = { name: "metrics", addr: SocketAddr.parse("10.43.0.9:9000") as SocketAddr };
    const http: Endpoint = { name: "http", addr: addr as SocketAddr };
    expect(httpAddr([other, http])).toBe(addr);
    expect(httpAddr([other])).toBeNull();
  });

  test("names_are_quoted_as_identifiers", () => {
    expect(quoted("omz_tasks")).toBe('"omz_tasks"');
    expect(quoted('a"b')).toBe('"a""b"');
  });
});

// Not Rust tests: the outputs of the Rust `url` crate for the same inputs, recorded from the Rust code.
describe("engines (parity with the url crate)", () => {
  // server, name, role, password, tls, ca file, `url` output, `node_postgres_url` output.
  const cases: [string, string, string, string, EngineTls, string, string | null, string | null][] = [
    [
      "postgres://omz@127.0.0.1/omz",
      "omz_tasks",
      "r",
      "a b'c\"@:/?#%é+&=",
      own(false),
      "/tmp/omz ca+é&x=y*-._~!",
      "postgres://r:a%20b'c%22%40%3A%2F%3F%23%%C3%A9+&%3D@127.0.0.1/omz_tasks",
      "postgres://r:a%20b'c%22%40%3A%2F%3F%23%%C3%A9+&%3D@127.0.0.1/omz_tasks?uselibpqcompat=true&sslmode=verify-ca&sslrootcert=%2Ftmp%2Fomz+ca%2B%C3%A9%26x%3Dy*-._%7E%21",
    ],
    [
      "postgres://omz@%2Fvar%2Frun:5432/omz?sslmode=prefer&sslmode=Require",
      "db?x#y z/é%41",
      "ro{le}",
      "pw",
      EngineTls.Off,
      "/ca",
      "postgres://ro%7Ble%7D:pw@%2Fvar%2Frun:5432/db%3Fx%23y%20z/%C3%A9%41?sslmode=prefer&sslmode=Require",
      "postgres://ro%7Ble%7D:pw@%2Fvar%2Frun:5432/db%3Fx%23y%20z/%C3%A9%41?sslmode=disable",
    ],
    ["postgres:///omz?sslmode=prefer", "x", "r", "p", EngineTls.Off, "/ca", null, null],
    [
      "postgres://u:p@[::1]:5432/omz?ssl%6Dode=verify-full&sslrootcert=file%3A+%2Fetc%2Fca.pem#frag",
      "x y",
      "r",
      "p",
      { kind: "verify", ca: null, host: true },
      "/ca",
      "postgres://r:p@[::1]:5432/x%20y?sslmode=verify-full#frag",
      "postgres://r:p@[::1]:5432/x%20y?sslmode=verify-full#frag",
    ],
    [
      "postgres://u:p@HOST.Example.com:5432/omz?sslmode=a+b%20c",
      "d",
      "r",
      "",
      EngineTls.NoVerify,
      "/ca",
      "postgres://r@HOST.Example.com:5432/d?sslmode=a+b+c",
      "postgres://r@HOST.Example.com:5432/d?sslmode=no-verify",
    ],
    [
      "postgresql://u@h:5432?sslmode=prefer",
      "n",
      "r",
      "p",
      own(true),
      "/c d",
      "postgresql://r:p@h:5432/n?sslmode=prefer",
      "postgresql://r:p@h:5432/n?sslmode=verify-full&sslrootcert=%2Fc+d",
    ],
    [
      "postgres://u@h/?",
      "n",
      "r",
      "p",
      own(true),
      "/c d",
      "postgres://r:p@h/n",
      "postgres://r:p@h/n?sslmode=verify-full&sslrootcert=%2Fc+d",
    ],
  ];

  test("urls match the url crate byte for byte", () => {
    for (const [server, name, role, password, tls, caFile, plain, node] of cases) {
      const db = new EngineDatabase({ name, role, password });
      expect([server, db.url(new URL(server))?.href ?? null]).toEqual([server, plain]);
      expect([server, engineDatabaseNodePostgresUrl(db, new URL(server), tls, caFile)?.href ?? null]).toEqual([
        server,
        node,
      ]);
    }
  });

  test("the tls mode is the pool's own sslmode, an explicit disable included", async () => {
    // An absent sslmode is sqlx's `prefer` (TLS used when the server offers it); `disable` stays `disable`.
    expect(await databaseTls(fakeState("postgres://omz:pw@db.example.com/omz", true))).toEqual(EngineTls.NoVerify);
    expect(await databaseTls(fakeState("postgres://omz:pw@db.example.com/omz", false))).toEqual(EngineTls.Off);
    expect(await databaseTls(fakeState("postgres://omz:pw@db.example.com/omz?sslmode=disable", true))).toEqual(
      EngineTls.Off,
    );
    expect(await databaseTls(fakeState("postgres://h/d?sslmode=require&ssl-mode=Verify-CA", true))).toEqual({
      kind: "verify",
      ca: null,
      host: false,
    });
    expect(await databaseTls(fakeState("postgres://h/d", true, { PGSSLMODE: "verify-full" }))).toEqual({
      kind: "verify",
      ca: null,
      host: true,
    });
  });

  test("the sslmode of a connection string is read as sqlx reads it", () => {
    expect(sslModeOf("postgres://h/d?sslmode=require&ssl-mode=Verify-CA")).toBe("verify-ca");
    expect(sslModeOf(new URL("postgres://h/d?sslmode=disable"))).toBe("disable");
    expect(() => sslModeOf("postgres://h/d?sslmode=bogus")).toThrow();
  });

  test("the root certificate is read from the file the pool names, or the error says why not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-engines-"));
    try {
      const file = join(dir, "ca.pem");
      writeFileSync(file, PEM);
      expect(await databaseTls(fakeState(`postgres://h/d?sslmode=require&sslrootcert=${file}`, true))).toEqual({
        kind: "verify",
        ca: PEM,
        host: false,
      });
      expect(await databaseTls(fakeState("postgres://h/d?sslmode=verify-full", true, { PGSSLROOTCERT: PEM }))).toEqual(
        { kind: "verify", ca: PEM, host: true },
      );
      const gone = join(dir, "gone.pem");
      const error = await databaseTls(fakeState(`postgres://h/d?sslmode=verify-ca&sslrootcert=${gone}`, true)).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(OmzError);
      // The reason after the path is the runtime's wording (Rust: `No such file or directory (os error 2)`).
      const body = (error as OmzError).body().error as { code: string; message: string; hint: string };
      expect(body.code).toBe("engine_database_unavailable");
      expect(body.message.startsWith(`cannot read the database's root certificate ${gone}: `)).toBe(true);
      expect(body.message).toContain("ENOENT");
      expect(body.hint).toBe("Check sslrootcert in [database] url of server.toml.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the debug output of an engine database hides the password", () => {
    const db = new EngineDatabase({ name: 'a"b', role: "r", password: "secret" });
    expect(String(db)).toBe('EngineDatabase { name: "a\\"b", role: "r", .. }');
    expect(new EngineDatabase({ name: 'a"b', role: "r", password: "secret" })).toEqual(db);
  });

  test("serve waits for a replaced engine's new pod before it answers, and not when the spec was kept", async () => {
    ROLLOUT_WAIT.everyMs = 1;
    try {
      for (const [applied, looks] of [
        ["Created", 3],
        ["Kept", 0],
      ] as const) {
        let asked = 0;
        const runtime = {
          ensure: () => Promise.resolve(applied),
          rollout: () => {
            asked += 1;
            return Promise.resolve(asked < 3 ? { kind: "Waiting", reason: "old pod" } : { kind: "Done", pod: "new" });
          },
          endpoints: (): Promise<Endpoint[]> => Promise.resolve([{ name: "http", addr: SocketAddr.parse("127.0.0.1:8080")! } as Endpoint]),
        } as unknown as Parameters<typeof serve>[0];
        const spec = { name: "omz-engine" } as unknown as Parameters<typeof serve>[1];
        await serve(runtime, spec, {} as Parameters<typeof serve>[2]);
        expect([applied, asked]).toEqual([applied, looks]);
      }
      // A pod that cannot start ends the wait at once; the caller's health check reports it.
      let asked = 0;
      const failing = {
        ensure: () => Promise.resolve("Created"),
        rollout: () => {
          asked += 1;
          return Promise.resolve({ kind: "Failing", reason: "ImagePullBackOff" });
        },
        endpoints: (): Promise<Endpoint[]> => Promise.resolve([{ name: "http", addr: SocketAddr.parse("127.0.0.1:8080")! } as Endpoint]),
      } as unknown as Parameters<typeof serve>[0];
      await serve(failing, { name: "omz-engine" } as unknown as Parameters<typeof serve>[1], {} as Parameters<typeof serve>[2]);
      expect(asked).toBe(1);
      // A surge rollout keeps the old pod serving until the new one is ready: the address comes at once.
      asked = 0;
      const surge = { name: "omz-engine", rollout: "surge" } as unknown as Parameters<typeof serve>[1];
      await serve(failing, surge, {} as Parameters<typeof serve>[2]);
      expect(asked).toBe(0);
    } finally {
      ROLLOUT_WAIT.everyMs = 1000;
    }
  });

  test("serve_passes_the_callers_signal_to_the_runtime", async () => {
    const seen: (AbortSignal | undefined)[] = [];
    const runtime = {
      ensure: async (_spec: unknown, _policy: unknown, options?: { signal?: AbortSignal }) => {
        seen.push(options?.signal);
        return {};
      },
      endpoints: async (_spec: unknown, options?: { signal?: AbortSignal }): Promise<Endpoint[]> => {
        seen.push(options?.signal);
        return [{ name: "http", addr: SocketAddr.parse("127.0.0.1:8080")! } as Endpoint];
      },
    } as unknown as Parameters<typeof serve>[0];
    const spec = { name: "omz-engine" } as unknown as Parameters<typeof serve>[1];
    const policy = {} as unknown as Parameters<typeof serve>[2];
    const controller = new AbortController();
    const addr = await serve(runtime, spec, policy, { signal: controller.signal });
    expect(String(addr)).toBe("127.0.0.1:8080");
    expect(seen).toEqual([controller.signal, controller.signal]);
    await serve(runtime, spec, policy);
    expect(seen.slice(2)).toEqual([undefined, undefined]);
  });
});
