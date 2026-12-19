import { describe, expect, test } from "bun:test";

import { Db } from "./db.ts";
import {
  addOptions,
  type Env,
  findNextField,
  loadPasswordFromLine,
  loadPasswordFromReader,
  newWithoutPgpass,
  parseIpAddr,
  parsePgUrl,
  type PgSystem,
  strippedHost,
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

function error(url: string, env: Record<string, string> = {}): string | undefined {
  try {
    parse(url, env);
    return undefined;
  } catch (caught) {
    return (caught as Error).message;
  }
}

function fresh() {
  return newWithoutPgpass(NO_ENV, BARE);
}

function testCase(input: string, result: string | Error, rest: string): void {
  const cursor = { rest: input };
  if (result instanceof Error) {
    expect(() => findNextField(cursor)).toThrow(result.message);
  } else {
    expect(findNextField(cursor)).toBe(result);
  }
  expect(cursor.rest).toBe(rest);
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

describe("sqlx pgpass.rs", () => {
  test("test_find_next_field", () => {
    testCase("foo:bar:baz", "foo", "bar:baz");
    testCase("foo\\\\:bar:baz", "foo\\", "bar:baz");
    testCase("foo\\::bar:baz", "foo:", "bar:baz");
    testCase("foo\\a:bar:baz", "fooa", "bar:baz");
    testCase("foo\\\\a:bar:baz", "foo\\a", "bar:baz");
    testCase("foo\\\\\\\\a:bar:baz", "foo\\\\a", "bar:baz");
    testCase("🦀:bar:baz", "🦀", "bar:baz");
    testCase("foo", new Error("Unexpected end of line"), "foo");
    testCase("foo\\:", new Error("Unexpected end of line"), "foo\\:");
    testCase("foo\\", new Error("Unexpected end of line"), "foo\\");
  });

  test("test_load_password_from_line", () => {
    expect(loadPasswordFromLine("localhost:5432:bar:foo:baz", "localhost", 5432, "foo", "bar")).toBe("baz");
    expect(loadPasswordFromLine("*:5432:bar:foo:baz", "localhost", 5432, "foo", "bar")).toBe("baz");
    expect(loadPasswordFromLine("localhost:5432:*:foo:baz", "localhost", 5432, "foo", undefined)).toBe("baz");
    expect(loadPasswordFromLine("thishost:5432:bar:foo:baz", "thathost", 5432, "foo", "bar")).toBeUndefined();
    expect(() => loadPasswordFromLine("localhost:5432:bar:foo", "localhost", 5432, "foo", "bar")).toThrow(
      "Unexpected end of line",
    );
    expect(loadPasswordFromLine("*:*:*:*:baz ", "localhost", 5432, "foo", "bar")).toBe("baz ");
    expect(loadPasswordFromLine("*:*:*:*:ba\\:z", "localhost", 5432, "foo", "bar")).toBe("ba:z");
    expect(loadPasswordFromLine("*:*:*:*:ba\\\\z", "localhost", 5432, "foo", "bar")).toBe("ba\\z");
    expect(loadPasswordFromLine("*:*:*:*:ba\\z", "localhost", 5432, "foo", "bar")).toBe("baz");
    expect(loadPasswordFromLine("*:*:*:*:baz\\", "localhost", 5432, "foo", "bar")).toBe("baz");
  });

  test("test_load_password_from_reader", () => {
    const file = new TextEncoder().encode(
      "localhost:5432:bar:foo:baz\n" +
        "# mixed line endings (also a comment!)\n" +
        "*:5432:bar:foo:baz\r\n" +
        "# trailing space, comment with CRLF! \r\n" +
        "thishost:5432:bar:foo:baz \n" +
        "# malformed line \n" +
        "thathost:5432:foobar:foo\n" +
        "# missing trailing newline\n" +
        "localhost:5432:*:foo:baz\n        ",
    );
    expect(loadPasswordFromReader(file, "localhost", 5432, "foo", "bar")).toBe("baz");
    expect(loadPasswordFromReader(file, "localhost", 5432, "foo", "foobar")).toBe("baz");
    expect(loadPasswordFromReader(file, "localhost", 5432, "foo", undefined)).toBe("baz");
    expect(loadPasswordFromReader(file, "thathost", 5432, "foo", "foobar")).toBeUndefined();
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
  });

  test("the first socket directory found is the default host", () => {
    const system = { ...BARE, exists: (path: string) => path === "/tmp/.s.PGSQL.5432" };
    expect(parse("postgres:///x", {}, system).host).toBe("/tmp");
    expect(() => toUrlLossy(parse("postgres:///x", {}, system))).toThrow(
      'BUG: generated un-parseable URL "postgres://tester@/tmp:5432"; error: empty host',
    );
  });

  test("the password comes from PGPASSFILE, then ~/.pgpass, only when none is given", () => {
    const files: Record<string, string> = {
      "/custom": "h:5432:x:tester:custom\n",
      "/home/.pgpass": "*:*:*:tester:home\n",
    };
    const system: PgSystem = {
      ...BARE,
      homeDir: () => "/home",
      readPgpass: (path) => (files[path] === undefined ? undefined : new TextEncoder().encode(files[path])),
    };
    expect(parse("postgres://h/x", { PGPASSFILE: "/custom" }, system).password).toBe("custom");
    expect(parse("postgres://h/y", { PGPASSFILE: "/custom" }, system).password).toBe("home");
    expect(parse("postgres://h/x", {}, system).password).toBe("home");
    expect(parse("postgres://h/x?password=", {}, system).password).toBe("");
    expect(parse("postgres://tester:given@h/x", {}, system).password).toBe("given");
    expect(parse("postgres://h/x", { PGPASSWORD: "env" }, system).password).toBe("env");
  });
});

describe("what sqlx accepted and rejected", () => {
  test("errors carry sqlx's text", () => {
    const cases: [string, string][] = [
      ["postgres://:5432/x", "empty host"],
      ["postgres://u@/db", "empty host"],
      ["postgres://h:99999/x", "invalid port number"],
      ["postgres://h:+5/x", "invalid port number"],
      ["postgres://h:5432:1/x", "invalid port number"],
      ["notaurl", "relative URL without a base"],
      ["postgres://[::1/x", "invalid IPv6 address"],
      ["postgres://h h/x", "invalid domain character"],
      ["postgres://h<x/x", "invalid domain character"],
      ["postgres://h/x?sslmode=bogus", 'error with configuration: unknown value "bogus" for `ssl_mode`'],
      ["postgres://h/x?sslmode=", 'error with configuration: unknown value "" for `ssl_mode`'],
      ["postgres://h/x?port=abc", "invalid digit found in string"],
      ["postgres://h/x?port=", "cannot parse integer from empty string"],
      ["postgres://h/x?port=+5", "invalid digit found in string"],
      ["postgres://h/x?port=65536", "number too large to fit in target type"],
      ["postgres://h/x?statement-cache-capacity=-1", "invalid digit found in string"],
      ["postgres://h/x?hostaddr=nope", "invalid IP address syntax"],
      ["postgres://h/x?hostaddr=01.2.3.4", "invalid IP address syntax"],
      ["postgres://h/x?hostaddr=fe80::1%25eth0", "invalid IP address syntax"],
      ["postgres://h/%FF", "invalid utf-8 sequence of 1 bytes from index 0"],
      ["postgres://%FF@h/x", "invalid utf-8 sequence of 1 bytes from index 0"],
      ["postgres://h/%E2%82", "incomplete utf-8 byte sequence from index 0"],
      ["postgres://h/%C0%80", "invalid utf-8 sequence of 1 bytes from index 0"],
    ];
    for (const [url, message] of cases) {
      expect([url, error(url)]).toEqual([url, `error with configuration: ${message}`]);
    }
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
      ["postgres://h:05/x#frag", { port: 5 }, "postgres://tester@h:5/x?sslmode=prefer&statement-cache-capacity=100"],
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

  test("IP addresses print as Rust prints them", () => {
    expect(parseIpAddr("::ffff:1.2.3.4")).toBe("::ffff:1.2.3.4");
    expect(parseIpAddr("::1.2.3.4")).toBe("::102:304");
    expect(parseIpAddr("1:0:0:2:0:0:0:3")).toBe("1:0:0:2::3");
    expect(parseIpAddr("1:0:0:2:2:0:0:3")).toBe("1::2:2:0:0:3");
    expect(parseIpAddr("ABCD::")).toBe("abcd::");
    expect(parseIpAddr("::")).toBe("::");
    expect(parseIpAddr("1:2:3:4:5:6:7::")).toBe("1:2:3:4:5:6:7:0");
    expect(parseIpAddr("1:2:3:4:5:6:7:8:9")).toBeUndefined();
    expect(parseIpAddr("1::2::3")).toBeUndefined();
  });

  test("a host the URL cannot hold makes to_url_lossy fail as sqlx panicked", () => {
    expect(() => toUrlLossy(parse("postgres://h/x?host=other%3A1"))).toThrow(
      'BUG: generated un-parseable URL "postgres://tester@other:1:5432"; error: invalid port number',
    );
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
