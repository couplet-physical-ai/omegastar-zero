import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Db } from "./db.ts";
import {
  addOptions,
  type Env,
  newWithoutPgpass,
  parsePgUrl,
  type PgConnectOptions,
  pgpassPassword,
  type PgSystem,
  PgUrlError,
  type SslMode,
  strippedHost,
  SYSTEM,
  toUrlLossy,
} from "./pgurl.ts";
import { TempDb } from "./testing.ts";

/// A machine with no sockets, no home and the user `tester`.
const BARE: PgSystem = {
  username: () => "tester",
  homeDir: () => undefined,
  exists: () => false,
  readPgpass: () => undefined,
};
const NO_ENV: Env = () => undefined;

function parse(url: string, env: Record<string, string> = {}, system: PgSystem = BARE) {
  return parsePgUrl(url, (name) => env[name], system);
}

/// Whether the parse refuses `url` with a [`PgUrlError`].
function refused(url: string, env: Record<string, string> = {}): boolean {
  try {
    parse(url, env);
    return false;
  } catch (caught) {
    return caught instanceof PgUrlError;
  }
}

function fresh() {
  return newWithoutPgpass(NO_ENV, BARE);
}

/// The password a one-line `.pgpass` gives for host `localhost`, port 5432, user `foo` and `database`.
function fromLine(line: string, database: string | undefined = "bar", host = "localhost"): string | undefined {
  return pgpassPassword(line, { host, port: 5432, username: "foo", database });
}

/// The password of a line whose host field is written `field`, looked up for `host`.
function byHostField(field: string, host: string): string | undefined {
  return fromLine(`${field}:5432:bar:foo:pw`, "bar", host);
}

/// The `hostaddr` the parse keeps for `text`.
function hostaddrOf(text: string): string | undefined {
  return parse(`postgres://h/x?hostaddr=${encodeURIComponent(text)}`).hostaddr;
}

/// `to_url_lossy`, or `PANIC <message>` where it threw, as the probe printed sqlx's panic.
function lossyOrPanic(options: PgConnectOptions): string {
  try {
    return toUrlLossy(options);
  } catch (error) {
    return `PANIC ${(error as Error).message}`;
  }
}

async function withTemp(run: (temp: TempDb) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) return;
  try {
    await run(temp);
  } finally {
    await temp.drop();
  }
}

function withQuery(base: string, query: string): string {
  return `${base}${base.includes("?") ? "&" : "?"}${query}`;
}

async function session(url: string): Promise<Record<string, unknown>> {
  const db = await Db.connect(url);
  try {
    const [row] = await db.sql.unsafe(
      "SELECT current_setting('application_name') AS app, current_setting('sslmode', true) AS sslmode, " +
        "current_setting('search_path') AS path, current_setting('extra_float_digits') AS digits, " +
        "current_setting('DateStyle') AS style, current_setting('TimeZone') AS zone, " +
        "current_setting('geqo') AS geqo, (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()) AS tls",
    );
    return { ...row };
  } finally {
    await db.close();
  }
}

describe("sqlx parse.rs", () => {
  test("it_parses_socket_correctly_from_parameter", () => {
    expect(parse("postgres:///?host=/var/run/postgres/").socket).toBe("/var/run/postgres/");
  });

  test("it_parses_host_correctly_from_parameter", () => {
    const opts = parse("postgres:///?host=google.database.com");
    expect(opts.socket).toBeUndefined();
    expect(opts.host).toBe("google.database.com");
  });

  test("it_parses_hostaddr_correctly_from_parameter", () => {
    const opts = parse("postgres:///?hostaddr=8.8.8.8");
    expect(opts.socket).toBeUndefined();
    expect(opts.host).toBe("localhost");
    expect(opts.hostaddr).toBe("8.8.8.8");
  });

  test("it_parses_port_correctly_from_parameter", () => {
    const opts = parse("postgres:///?port=1234");
    expect(opts.socket).toBeUndefined();
    expect(opts.port).toBe(1234);
  });

  test("it_parses_dbname_correctly_from_parameter", () => {
    const opts = parse("postgres:///?dbname=some_db");
    expect(opts.socket).toBeUndefined();
    expect(opts.database).toBe("some_db");
  });

  test("it_parses_user_correctly_from_parameter", () => {
    const opts = parse("postgres:///?user=some_user");
    expect(opts.socket).toBeUndefined();
    expect(opts.username).toBe("some_user");
  });

  test("it_parses_password_correctly_from_parameter", () => {
    const opts = parse("postgres:///?password=some_pass");
    expect(opts.socket).toBeUndefined();
    expect(opts.password).toBe("some_pass");
  });

  test("it_parses_application_name_correctly_from_parameter", () => {
    expect(parse("postgres:///?application_name=some_name").applicationName).toBe("some_name");
  });

  test("it_parses_username_with_at_sign_correctly", () => {
    expect(parse("postgres://user@hostname:password@hostname:5432/database").username).toBe("user@hostname");
  });

  test("it_parses_password_with_non_ascii_chars_correctly", () => {
    expect(parse("postgres://username:p@ssw0rd@hostname:5432/database").password).toBe("p@ssw0rd");
  });

  test("it_parses_socket_correctly_percent_encoded", () => {
    // `PathBuf` equality ignores the trailing slash the Rust test wrote.
    expect(parse("postgres://%2Fvar%2Flib%2Fpostgres/database").socket).toBe("/var/lib/postgres");
  });

  test("it_parses_socket_correctly_with_username_percent_encoded", () => {
    const opts = parse("postgres://some_user@%2Fvar%2Flib%2Fpostgres/database");
    expect(opts.username).toBe("some_user");
    expect(opts.socket).toBe("/var/lib/postgres");
    expect(opts.database).toBe("database");
  });

  test("it_parses_libpq_options_correctly", () => {
    const opts = parse("postgres:///?options=-c%20synchronous_commit%3Doff%20--search_path%3Dpostgres");
    expect(opts.options).toBe("-c synchronous_commit=off --search_path=postgres");
  });

  test("it_parses_sqlx_options_correctly", () => {
    const opts = parse("postgres:///?options[synchronous_commit]=off&options[search_path]=postgres");
    expect(opts.options).toBe("-c synchronous_commit=off -c search_path=postgres");
  });

  test("it_returns_the_parsed_url_when_socket", () => {
    const opts = parse("postgres://username@%2Fvar%2Flib%2Fpostgres/database");
    expect(toUrlLossy(opts)).toBe(
      "postgres://username@%2Fvar%2Flib%2Fpostgres:5432/database?sslmode=prefer&statement-cache-capacity=100",
    );
  });

  test("it_returns_the_parsed_url_when_host", () => {
    const opts = parse("postgres://username:p@ssw0rd@hostname:5432/database");
    expect(toUrlLossy(opts)).toBe(
      "postgres://username:p%40ssw0rd@hostname:5432/database?sslmode=prefer&statement-cache-capacity=100",
    );
  });

  test("built_url_can_be_parsed", () => {
    const opts = parse("postgres://username:p@ssw0rd@hostname:5432/database");
    expect(() => parse(toUrlLossy(opts))).not.toThrow();
  });

  test("ipv6_url_round_trips", () => {
    const opts = parse("postgres://username:p%40ssw0rd@[2001:db8::1]:5432/database");
    expect(opts.host).toBe("[2001:db8::1]");
    expect(strippedHost(opts)).toBe("2001:db8::1");
    expect(toUrlLossy(opts)).toBe(
      "postgres://username:p%40ssw0rd@[2001:db8::1]:5432/database?sslmode=prefer&statement-cache-capacity=100",
    );
  });
});

describe("sqlx mod.rs", () => {
  test("test_options_formatting", () => {
    const options = addOptions(fresh(), [["geqo", "off"]]);
    expect(options.options).toBe("-c geqo=off");
    expect(addOptions(options, [["search_path", "sqlx"]]).options).toBe("-c geqo=off -c search_path=sqlx");
    expect(
      addOptions(fresh(), [
        ["geqo", "off"],
        ["statement_timeout", "5min"],
      ]).options,
    ).toBe("-c geqo=off -c statement_timeout=5min");
    expect(addOptions(fresh(), [["application_name", "/back\\slash/ and\\ spaces"]]).options).toBe(
      "-c application_name=/back\\\\slash/\\ and\\\\\\ spaces",
    );
    expect(fresh().options).toBeUndefined();
  });
});

// sqlx's pgpass.rs cases, read by the `pgpass` package. Where the package reads a line differently, the case
// expects the package's value and says what sqlx gave (EDGE, in the release notes).
describe("sqlx pgpass.rs", () => {
  test("test_find_next_field, as the host field of a line", () => {
    expect(byHostField("foo", "foo")).toBe("pw");
    expect(byHostField("foo\\:", "foo:")).toBe("pw");
    expect(byHostField("foo\\\\a", "foo\\a")).toBe("pw");
    expect(byHostField("foo\\\\\\\\a", "foo\\\\a")).toBe("pw");
    expect(byHostField("🦀", "🦀")).toBe("pw");
    // EDGE: sqlx read `foo\\` as `foo\` ending at the `:`; the package takes `\:` as an escaped colon.
    expect(byHostField("foo\\\\", "foo\\")).toBeUndefined();
    // EDGE: sqlx dropped a backslash before an ordinary character (`fooa`); the package keeps it.
    expect(byHostField("foo\\a", "fooa")).toBeUndefined();
    expect(byHostField("foo\\a", "foo\\a")).toBe("pw");
    // A line that ends inside a field has no password.
    for (const field of ["foo", "foo\\:", "foo\\"]) expect(fromLine(`localhost:5432:bar:${field}`)).toBeUndefined();
  });

  test("test_load_password_from_line", () => {
    expect(fromLine("localhost:5432:bar:foo:baz")).toBe("baz");
    expect(fromLine("*:5432:bar:foo:baz")).toBe("baz");
    expect(fromLine("localhost:5432:*:foo:baz", undefined)).toBe("baz");
    expect(fromLine("thishost:5432:bar:foo:baz", "bar", "thathost")).toBeUndefined();
    expect(fromLine("localhost:5432:bar:foo")).toBeUndefined();
    expect(fromLine("*:*:*:*:baz ")).toBe("baz ");
    expect(fromLine("*:*:*:*:ba\\:z")).toBe("ba:z");
    expect(fromLine("*:*:*:*:ba\\\\z")).toBe("ba\\z");
    // EDGE: sqlx gave `baz` for both (a stray backslash dropped); the package keeps the backslash.
    expect(fromLine("*:*:*:*:ba\\z")).toBe("ba\\z");
    expect(fromLine("*:*:*:*:baz\\")).toBe("baz\\");
  });

  test("test_load_password_from_reader", () => {
    const file =
      "localhost:5432:bar:foo:baz\n" +
      "# mixed line endings (also a comment!)\n" +
      "*:5432:bar:foo:baz\r\n" +
      "# trailing space, comment with CRLF! \r\n" +
      "thishost:5432:bar:foo:baz \n" +
      "# malformed line \n" +
      "thathost:5432:foobar:foo\n" +
      "# missing trailing newline\n" +
      "localhost:5432:*:foo:baz\n        ";
    const lookup = (host: string, database: string | undefined) =>
      pgpassPassword(file, { host, port: 5432, username: "foo", database });
    expect(lookup("localhost", "bar")).toBe("baz");
    expect(lookup("localhost", "foobar")).toBe("baz");
    expect(lookup("localhost", undefined)).toBe("baz");
    expect(lookup("thathost", "foobar")).toBeUndefined();
  });

  test("lines the package reads differently from sqlx (EDGE)", () => {
    // Shorter than 11 characters: sqlx matched it, the package skips it.
    expect(fromLine("*:*:*:*:pw")).toBeUndefined();
    // An empty database field: sqlx matched it when the URL named no database, the package skips it.
    expect(fromLine("localhost:5432::foo:baz", undefined)).toBeUndefined();
    // The port compares as a number.
    expect(fromLine("localhost:05432:bar:foo:baz")).toBe("baz");
  });
});

describe("PG* environment and .pgpass", () => {
  test("PG variables are the defaults the URL overrides", () => {
    const env = {
      PGHOST: "pghost",
      PGPORT: "7777",
      PGUSER: "bob",
      PGDATABASE: "d",
      PGSSLMODE: "REQUIRE",
      PGAPPNAME: "app",
      PGOPTIONS: "-c x=1",
      PGHOSTADDR: "10.0.0.1",
      PGPASSWORD: "envpw",
      PGSSLROOTCERT: "/root.pem",
      PGSSLCERT: "-----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----",
    };
    expect(parse("postgres:///", env)).toEqual({
      host: "pghost",
      port: 7777,
      hostaddr: "10.0.0.1",
      username: "bob",
      password: "envpw",
      database: "d",
      sslMode: "require",
      sslRootCert: { kind: "file", path: "/root.pem" },
      sslClientCert: { kind: "inline", pem: env.PGSSLCERT },
      statementCacheCapacity: 100,
      applicationName: "app",
      extraFloatDigits: "2",
      options: "-c x=1",
    });
    const over = parse("postgres://u:p@h:1/x?sslmode=disable&options=-c%20y%3D2&application_name=z", env);
    expect([over.host, over.port, over.username, over.password, over.database]).toEqual(["h", 1, "u", "p", "x"]);
    expect([over.sslMode, over.options, over.applicationName]).toEqual(["disable", "-c x=1 -c y=2", "z"]);
  });

  test("bad PG variables fall back to the defaults", () => {
    const opts = parse("postgres://h/x", { PGPORT: "abc", PGSSLMODE: "nope", PGHOSTADDR: "bad" });
    expect([opts.port, opts.sslMode, opts.hostaddr]).toEqual([5432, "prefer", undefined]);
    expect(parse("postgres://h/x", { PGPORT: "+7", PGHOSTADDR: "fe80::1%eth0" })).toMatchObject({ port: 7 });
    expect(parse("postgres://h/x", { PGHOSTADDR: "fe80::1%eth0" }).hostaddr).toBeUndefined();
  });

  test("the first socket directory found is the default host", () => {
    const system = { ...BARE, exists: (path: string) => path === "/tmp/.s.PGSQL.5432" };
    expect(parse("postgres:///x", {}, system).host).toBe("/tmp");
    expect(() => toUrlLossy(parse("postgres:///x", {}, system))).toThrow("BUG: generated un-parseable URL");
  });

  test("the password comes from PGPASSFILE, then ~/.pgpass, only when none is given", () => {
    const files: Record<string, string> = {
      "/custom": "h:5432:x:tester:custom\n",
      "/home/.pgpass": "*:*:*:tester:home\n",
    };
    const system: PgSystem = { ...BARE, homeDir: () => "/home", readPgpass: (path) => files[path] };
    expect(parse("postgres://h/x", { PGPASSFILE: "/custom" }, system).password).toBe("custom");
    expect(parse("postgres://h/y", { PGPASSFILE: "/custom" }, system).password).toBe("home");
    expect(parse("postgres://h/x", {}, system).password).toBe("home");
    expect(parse("postgres://h/x?password=", {}, system).password).toBe("");
    expect(parse("postgres://tester:given@h/x", {}, system).password).toBe("given");
    expect(parse("postgres://h/x", { PGPASSWORD: "env" }, system).password).toBe("env");
  });

  test("a .pgpass the group or others may read is not used", () => {
    const dir = mkdtempSync(join(tmpdir(), "pgurl-"));
    try {
      const file = join(dir, ".pgpass");
      writeFileSync(file, "*:*:*:*:secret\n");
      chmodSync(file, 0o600);
      expect(SYSTEM.readPgpass(file)).toBe("*:*:*:*:secret\n");
      chmodSync(file, 0o640);
      expect(SYSTEM.readPgpass(file)).toBeUndefined();
      expect(SYSTEM.readPgpass(join(dir, "missing"))).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("what sqlx accepted and rejected", () => {
  test("URLs sqlx refused are refused", () => {
    const cases = [
      "postgres://:5432/x",
      "postgres://u@/db",
      "postgres://h:99999/x",
      "postgres://h:+5/x",
      "postgres://h:5432:1/x",
      "notaurl",
      "postgres://[::1/x",
      "postgres://h h/x",
      "postgres://h<x/x",
      "postgres://h/x?sslmode=bogus",
      "postgres://h/x?sslmode=",
      "postgres://h/x?port=abc",
      "postgres://h/x?port=",
      "postgres://h/x?port=+5",
      "postgres://h/x?port=65536",
      "postgres://h/x?statement-cache-capacity=-1",
      "postgres://h/x?statement-cache-capacity=18446744073709551616",
      "postgres://h/x?hostaddr=nope",
      "postgres://h/x?hostaddr=01.2.3.4",
      "postgres://h/x?hostaddr=fe80::1%25eth0",
      "postgres://h/%FF",
      "postgres://%FF@h/x",
      "postgres://h/%E2%82",
      "postgres://h/%C0%80",
      "postgres://%2F%FF/x",
    ];
    expect(cases.filter((url) => !refused(url))).toEqual([]);
  });

  test("odd but valid URLs read as sqlx read them", () => {
    const cases: [string, Partial<ReturnType<typeof parse>>, string][] = [
      ["mysql://x", { host: "x" }, "postgres://tester@x:5432?sslmode=prefer&statement-cache-capacity=100"],
      ["postgres://h/a/b", { database: "a/b" }, "postgres://tester@h:5432/a/b?sslmode=prefer&statement-cache-capacity=100"],
      ["postgres:h/x", { host: "localhost", database: "h/x" }, "postgres://tester@localhost:5432/h/x?sslmode=prefer&statement-cache-capacity=100"],
      ["postgres://u:@h/x", { username: "u" }, "postgres://u@h:5432/x?sslmode=prefer&statement-cache-capacity=100"],
      ["postgres://u:p:q@h/x", { password: "p:q" }, "postgres://u:p%3Aq@h:5432/x?sslmode=prefer&statement-cache-capacity=100"],
      ["postgres://Hést/x", { host: "H%C3%A9st" }, "postgres://tester@H%C3%A9st:5432/x?sslmode=prefer&statement-cache-capacity=100"],
      ["postgres://h%/x%zz", { host: "h%", database: "x%zz" }, "postgres://tester@h%:5432/x%zz?sslmode=prefer&statement-cache-capacity=100"],
      ["postgres://%FF/x", { host: "%FF" }, "postgres://tester@%FF:5432/x?sslmode=prefer&statement-cache-capacity=100"],
      ["postgres://h:05/x#frag", { port: 5 }, "postgres://tester@h:5/x?sslmode=prefer&statement-cache-capacity=100"],
      ["postgres://h/x?port=%2B7", { port: 7 }, "postgres://tester@h:7/x?sslmode=prefer&statement-cache-capacity=100"],
      [
        "postgres://h/db%20name?application_name=a+b&options[x]=y%20z&options=a&unknown=1",
        { database: "db name", applicationName: "a b", options: "-c x=y\\ z a" },
        "postgres://tester@h:5432/db%20name?sslmode=prefer&statement-cache-capacity=100",
      ],
      [
        "postgres://u:p@h/x?host=/sock&password=q&statement-cache-capacity=7",
        { host: "h", socket: "/sock", password: "q", statementCacheCapacity: 7 },
        "postgres://u:q@%2Fsock:5432/x?sslmode=prefer&statement-cache-capacity=7",
      ],
      [
        "postgres://h/x?sslcert=/c&sslkey=/k&ssl-mode=Verify-Full&ssl-ca=/a%20b&hostaddr=0:0:0:0:0:0:0:1",
        {
          sslMode: "verify-full",
          sslRootCert: { kind: "file", path: "/a b" },
          sslClientCert: { kind: "file", path: "/c" },
          sslClientKey: { kind: "file", path: "/k" },
          hostaddr: "::1",
        },
        "postgres://tester@h:5432/x?hostaddr=%3A%3A1&sslmode=verify-full&sslrootcert=file%3A+%2Fa+b&sslcert=file%3A+%2Fc&sslkey=file%3A+%2Fk&statement-cache-capacity=100",
      ],
      [
        "postgres://u%20x:p%2Fw%3A@h/caf%C3%A9?user=a%3Ab",
        { username: "a:b", password: "p/w:", database: "café" },
        "postgres://a:p%2Fw%3A@h:5432/caf%C3%A9?sslmode=prefer&statement-cache-capacity=100",
      ],
    ];
    for (const [url, fields, lossy] of cases) {
      const opts = parse(url);
      expect([url, opts]).toMatchObject([url, fields]);
      expect([url, toUrlLossy(opts)]).toEqual([url, lossy]);
    }
  });

  test("hostaddr takes what IpAddr took, IPv6 as Rust writes it", () => {
    expect(hostaddrOf("::1.2.3.4")).toBe("::102:304");
    expect(hostaddrOf("1:0:0:2:0:0:0:3")).toBe("1:0:0:2::3");
    expect(hostaddrOf("1:0:0:2:2:0:0:3")).toBe("1::2:2:0:0:3");
    expect(hostaddrOf("ABCD::")).toBe("abcd::");
    expect(hostaddrOf("::")).toBe("::");
    expect(hostaddrOf("1:2:3:4:5:6:7::")).toBe("1:2:3:4:5:6:7:0");
    expect(hostaddrOf("0.0.0.0")).toBe("0.0.0.0");
    // Rust writes an IPv4-mapped address with its IPv4 part dotted.
    expect(hostaddrOf("::ffff:1.2.3.4")).toBe("::ffff:1.2.3.4");
    expect(hostaddrOf("0:0:0:0:0:FFFF:FF02:304")).toBe("::ffff:255.2.3.4");
    expect(hostaddrOf("::ffff:0:0")).toBe("::ffff:0.0.0.0");
    expect(hostaddrOf("::fffe:102:304")).toBe("::fffe:102:304");
    expect(hostaddrOf("1::ffff:102:304")).toBe("1::ffff:102:304");
    expect(toUrlLossy(parse("postgres://h/x?hostaddr=::ffff:1.2.3.4"))).toBe(
      "postgres://tester@h:5432/x?hostaddr=%3A%3Affff%3A1.2.3.4&sslmode=prefer&statement-cache-capacity=100",
    );
    for (const bad of ["1:2:3:4:5:6:7:8:9", "1::2::3", "::ffff:01.2.3.4", "1.2.3", "1.2.3.4 ", "[::1]"]) {
      expect([bad, refused(`postgres://h/x?hostaddr=${encodeURIComponent(bad)}`)]).toEqual([bad, true]);
    }
  });

  test("an empty user info before an empty host reads as none where the url crate took it", () => {
    const none = "postgres://tester@localhost:5432?sslmode=prefer&statement-cache-capacity=100";
    for (const url of ["postgres://@", "POSTGRES://@", " postgres://@\t", "postgres://:@", "postgres://:@?x", "postgres://:@#x"]) {
      expect([url, toUrlLossy(parse(url))]).toEqual([url, none]);
    }
    expect(parse("postgres://:@/db")).toMatchObject({ host: "localhost", username: "tester", database: "db" });
    expect(parse("postgres://:@", { PGUSER: "env", PGHOST: "pg" })).toMatchObject({ host: "pg", username: "env" });
    for (const url of ["postgres://@/db", "postgres://@?x", "postgres://::@/db", "postgres://u:@/db", "postgres://:p@/db"]) {
      expect([url, refused(url)]).toEqual([url, true]);
    }
    for (const url of ["postgres://:@:5432/db", "http://@", "http://:@/", "file://@", "ws://:@"]) expect([url, refused(url)]).toEqual([url, true]);
  });

  test("a host the URL cannot hold makes to_url_lossy fail as sqlx panicked", () => {
    expect(() => toUrlLossy(parse("postgres://h/x?host=other%3A1"))).toThrow(
      'BUG: generated un-parseable URL "postgres://tester@other:1:5432"',
    );
  });
});

// The sqlx-postgres library comparison uses a corpus of 713 cases.
// Cases cover sqlx tests, server URL literals, 400 seeded combinations, `PG*` environments, and `.pgpass` lookups.
// Another 122 cases cover URL syntax accepted or refused by the `url` crate.
// The real sqlx-postgres 0.9.1 `PgConnectOptions::from_str` and `to_url_lossy` produced every answer.
// The fixtures use user `localuser`, renamed in the files.
// `HOME` contains `home.pgpass` for the `pgpass` group and an empty home for other cases.
// `@PGPASS2` identifies `pgpass2`.
describe("the sqlx 0.9.1 corpus", () => {
  interface Case {
    id: number;
    group: string;
    url: string;
    env: Record<string, string>;
  }
  interface Answer {
    id: number;
    ok: boolean;
    lossy?: string;
    o?: Record<string, unknown>;
  }
  const dir = join(import.meta.dir, "testdata", "pgurl");
  const lines = <T,>(name: string): T[] =>
    readFileSync(join(dir, name), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as T);
  const files: Record<string, string> = {
    "/pgurl-home/.pgpass": readFileSync(join(dir, "home.pgpass"), "utf8"),
    "/pgurl-pgpass2": readFileSync(join(dir, "pgpass2"), "utf8"),
  };
  const RUST_MODES: Record<SslMode, string> = {
    disable: "Disable",
    allow: "Allow",
    prefer: "Prefer",
    require: "Require",
    "verify-ca": "VerifyCa",
    "verify-full": "VerifyFull",
  };

  /// `options` in the shape the probe printed `PgConnectOptions`.
  function asRust(options: PgConnectOptions): Record<string, unknown> {
    const root = options.sslRootCert;
    return {
      host: options.host,
      port: options.port,
      hostaddr: options.hostaddr ?? null,
      socket: options.socket ?? null,
      username: options.username,
      password: options.password ?? null,
      database: options.database ?? null,
      sslMode: RUST_MODES[options.sslMode],
      sslRootCert: root === undefined ? null : root.kind === "file" ? { file: root.path } : { inline: true },
      applicationName: options.applicationName ?? null,
      options: options.options ?? null,
    };
  }

  /// Every case whose answer differs from sqlx's, with the fields that differ.
  function mismatches(casesFile: string, answersFile: string): [string, string[]][] {
    const answers = new Map(lines<Answer>(answersFile).map((answer) => [answer.id, answer]));
    const out: [string, string[]][] = [];
    for (const c of lines<Case>(casesFile)) {
      const want = answers.get(c.id);
      if (want === undefined) throw new Error(`no answer for case ${c.id}`);
      const env = Object.fromEntries(
        Object.entries(c.env).map(([key, value]) => [key, value === "@PGPASS2" ? "/pgurl-pgpass2" : value]),
      );
      const system: PgSystem = {
        username: () => "localuser",
        homeDir: () => (c.group === "pgpass" ? "/pgurl-home" : "/pgurl-nohome"),
        exists: () => false,
        readPgpass: (path) => files[path],
      };
      let got: PgConnectOptions | undefined;
      try {
        got = parsePgUrl(c.url, (name) => env[name], system);
      } catch (error) {
        if (!(error instanceof PgUrlError)) out.push([c.url, [`threw ${String(error)}`]]);
        else if (want.ok) out.push([c.url, ["refused"]]);
        continue;
      }
      if (!want.ok) {
        out.push([c.url, ["accepted"]]);
        continue;
      }
      const rust = asRust(got);
      const differ = Object.keys(want.o ?? {}).filter((key) => JSON.stringify(rust[key]) !== JSON.stringify(want.o?.[key]));
      // A panic compares up to the URL sqlx could not read back (the url crate's error text is wording).
      const mine = lossyOrPanic(got);
      if (want.lossy?.startsWith("PANIC ") ? !want.lossy.startsWith(mine) : mine !== want.lossy) differ.push("lossy");
      if (differ.length > 0) out.push([c.url, differ]);
    }
    return out;
  }

  test("all 713 cases read as sqlx read them", () => {
    expect(mismatches("cases.jsonl", "oracle.jsonl")).toEqual([]);
  });

  test("URL syntax: taken and refused as sqlx took and refused it", () => {
    expect(mismatches("url-cases.jsonl", "url-oracle.jsonl")).toEqual([]);
  });
});

describe("connecting with URL parameters", () => {
  test("sslmode, application_name and options apply and do not leak as settings", () =>
    withTemp(async (temp) => {
      const prefer = await session(withQuery(temp.url, "sslmode=prefer"));
      const tlsOn = (await session(withQuery(temp.url, "sslmode=require")))["tls"];
      expect(prefer).toMatchObject({ app: "", sslmode: null, path: "omz", digits: "2", style: "ISO, MDY", zone: "UTC" });
      expect(prefer["tls"]).toBe(tlsOn);
      expect((await session(withQuery(temp.url, "sslmode=disable")))["tls"]).toBe(false);
      expect(await session(withQuery(temp.url, "application_name=x&options[geqo]=off"))).toMatchObject({
        app: "x",
        sslmode: null,
        geqo: "off",
        path: "omz",
      });
      expect(
        await session(withQuery(temp.url, "options=-c%20search_path%3Dpublic%20-c%20DateStyle%3DGerman")),
      ).toMatchObject({ path: "omz", style: "ISO, MDY" });
    }));

  test("connect keeps the URL and what sqlx read from it", () =>
    withTemp(async (temp) => {
      const url = withQuery(temp.url, "application_name=y");
      const db = await Db.connect(url);
      try {
        expect(db.url()).toBe(url);
        expect(db.connectOptions().applicationName).toBe("y");
        expect(db.connectOptions().database).toBe(temp.name);
      } finally {
        await db.close();
      }
    }));

  test("verify-full refuses a certificate no root vouches for", () =>
    withTemp(async (temp) => {
      const tls = (await session(withQuery(temp.url, "sslmode=require")))["tls"];
      if (tls !== true) return;
      let failed: unknown;
      try {
        await Db.connect(withQuery(temp.url, "sslmode=verify-full"));
      } catch (caught) {
        failed = caught;
      }
      expect((failed as { kind?: string } | undefined)?.kind).toBe("db");
    }));
});
