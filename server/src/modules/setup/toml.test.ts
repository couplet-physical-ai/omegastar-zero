import {
  toml,
} from "../../core/index.ts";
import { describe, expect, test } from "bun:test";


/// Inputs and the text toml 1.2.3's `Table::to_string()` printed for them (generated with the Rust crate); the plain
/// server.toml cases still print the same bytes.
const CASES: [string, string, string][] = [
  [
    "a top-level value comes before the tables",
    "listen = \"0.0.0.0:7443\"\n[runtime]\nnamespace = \"omz\"\n",
    "listen = \"0.0.0.0:7443\"\n\n[runtime]\nnamespace = \"omz\"\n",
  ],
  [
    "server.toml sections are sorted with their keys",
    "listen = \"0.0.0.0:7443\"\n[runtime]\nnamespace = \"omz\"\ndaemon_address = \"192.0.2.5\"\nkeycloak_health_url = \"http://10.43.0.6:9180/kc/health/ready\"\n[keycloak]\nurl = \"http://10.43.0.6:8180/kc\"\nadmin_user = \"admin\"\nadmin_password = \"p\\\"w'd\\\\x\"\n[vault]\nurl = \"http://10.43.0.7:8280/vault\"\n[zulip]\nurl = \"http://10.43.0.8:80\"\n",
    "listen = \"0.0.0.0:7443\"\n\n[keycloak]\nadmin_password = '''p\"w'd\\x'''\nadmin_user = \"admin\"\nurl = \"http://10.43.0.6:8180/kc\"\n\n[runtime]\ndaemon_address = \"192.0.2.5\"\nkeycloak_health_url = \"http://10.43.0.6:9180/kc/health/ready\"\nnamespace = \"omz\"\n\n[vault]\nurl = \"http://10.43.0.7:8280/vault\"\n\n[zulip]\nurl = \"http://10.43.0.8:80\"\n",
  ],
  [
    "every kind of value, key and table layout",
    "zz = 1\na = { b = 1, c = \"x\" }\nb = [1, 2, 3]\nc = []\nd = [{ x = 1 }, { y = 2 }]\ne = [[1, 2], [\"a\"]]\nf = 1.0\ng = 1.5\nh = -0.0\ni = 1e20\nj = 1.5e-7\nk = true\nl = \"multi\\nline\"\nm = \"with \\\"quotes\\\" here\"\nn = \"tab\\there\"\no = \"bell\\u0007\"\np = \"it's\"\nq = \"it's \\\"both\\\"\"\nr = \"\"\ns = \"ünïcode\"\nt = 'back\\slash'\nu = \"a\\\"\\\"\\\"b\\nc\"\n\"weird key\" = 1\n\"k'q\" = 2\n'k\"q' = 3\n[x.y.z]\nw = 1\n[x]\nv = 2\n[[arr]]\na = 1\n[[arr]]\n[arr.sub]\nb = 2\n[empty]\n[parent.child]\n",
    "b = [1, 2, 3]\nc = []\ne = [[1, 2], [\"a\"]]\nf = 1.0\ng = 1.5\nh = -0.0\ni = 100000000000000000000.0\nj = 0.00000015\nk = true\n'k\"q' = 3\n\"k'q\" = 2\nl = \"\"\"\nmulti\nline\"\"\"\nm = 'with \"quotes\" here'\nn = \"tab\\there\"\no = \"bell\\u0007\"\np = \"it's\"\nq = \"\"\"it's \"both\"\"\"\"\nr = \"\"\ns = \"ünïcode\"\nt = 'back\\slash'\nu = '''\na\"\"\"b\nc'''\n\"weird key\" = 1\nzz = 1\n\n[a]\nb = 1\nc = \"x\"\n\n[[arr]]\na = 1\n\n[[arr]]\n\n[arr.sub]\nb = 2\n\n[[d]]\nx = 1\n\n[[d]]\ny = 2\n\n[empty]\n\n[parent.child]\n\n[x]\nv = 2\n\n[x.y.z]\nw = 1\n",
  ],
  [
    "the setup keys of server.toml",
    "domain = \"work.example.com\"\ndatabase_url = \"postgres://u:p@db/omz\"\n[keycloak]\nurl = \"http://kc\"\n",
    "database_url = \"postgres://u:p@db/omz\"\ndomain = \"work.example.com\"\n\n[keycloak]\nurl = \"http://kc\"\n",
  ],
  [
    "special floats, mixed arrays and nested inline tables",
    "inf1 = inf\nnan1 = nan\nmixed = [1, { a = 1 }]\nnested = { a = { b = [1, { c = 2 }] }, d = {} }\n",
    "inf1 = inf\nmixed = [1, { a = 1 }]\nnan1 = nan\n\n[nested.a]\nb = [1, { c = 2 }]\n\n[nested.d]\n",
  ],
];

// Cases whose bytes smol-toml still writes exactly as toml 1.2.3 did keep their byte goldens. The others differ only
// in quoting, array spacing and float form (listed in the DONE report's release notes); for them the written file
// must read back to the same values.
const SAME_BYTES = new Set(["a top-level value comes before the tables", "the setup keys of server.toml"]);

/// Every value must come back unchanged, `-0.0` as negative zero.
function values(table: unknown): unknown {
  return JSON.parse(
    JSON.stringify(table, (_key, value: unknown) =>
      typeof value === "bigint" ? `${value}n` : Object.is(value, -0) ? "-0" : Number.isNaN(value) ? "NaN" : value,
    ),
  );
}

describe("server.toml writing (core toml, smol-toml)", () => {
  for (const [name, input, output] of CASES) {
    if (SAME_BYTES.has(name)) {
      test(`${name}: the same bytes as toml 1.2.3`, () => {
        expect(toml.toTomlString(toml.parseToml(input))).toBe(output);
      });
    } else {
      test(`${name}: the written file reads back to the same values`, () => {
        const parsed = toml.parseToml(input);
        const written = toml.toTomlString(parsed);
        expect(written).not.toBe(output);
        expect(values(toml.parseToml(written))).toEqual(values(parsed));
        // and toml 1.2.3's own bytes read to the same values too, so either file reads the same
        expect(values(toml.parseToml(output))).toEqual(values(parsed));
      });
    }
  }

  test("negative zero is written as -0.0, as toml 1.2.3 wrote it", () => {
    const written = toml.toTomlString(toml.parseToml("h = -0.0\nz = 0.0\n"));
    expect(written).toBe("h = -0.0\nz = 0.0\n");
    const back = toml.parseToml(written) as Record<string, unknown>;
    expect([Object.is(back["h"], -0), Object.is(back["z"], 0)]).toEqual([true, true]);
  });

  test("a table built in code writes like a parsed one", () => {
    const table: Record<string, unknown> = { runtime: { namespace: "omz" }, listen: "0.0.0.0:7443" };
    (table["runtime"] as Record<string, unknown>)["daemon_address"] = "192.0.2.5";
    table["vault"] = { url: "http://10.43.0.7:8280/vault" };
    expect(toml.toTomlString(table)).toBe(
      'listen = "0.0.0.0:7443"\n\n[runtime]\ndaemon_address = "192.0.2.5"\nnamespace = "omz"\n\n[vault]\nurl = "http://10.43.0.7:8280/vault"\n',
    );
    expect(toml.toTomlString({})).toBe("");
  });

  test("keys and strings that need quoting read back unchanged", () => {
    const keys = ["plain_key-1", "", "a.b", "a\\b", "a'\\b", "weird key"];
    const strings = ["http://x:1/a b", "line\r", "a\u007f", 'p"w\'d\\x', "multi\nline", "ünïcode"];
    const table: Record<string, unknown> = {};
    keys.forEach((key, index) => {
      table[key] = strings[index];
    });
    expect(toml.parseToml(toml.toTomlString(table))).toEqual(table);
  });
});
