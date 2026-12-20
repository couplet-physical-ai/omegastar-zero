import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ProfileError } from "./errors.ts";
import { Overrides, type Profile, Profiles, Secret, defaultPath, pathFrom } from "./file.ts";

const dirs: string[] = [];

function tempdir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omz-profile-"));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function sample(): Profiles {
  const file = new Profiles({ current: "work" });
  file.profiles.set("work", {
    url: "https://203.0.113.7:7443",
    fingerprint: "ab".repeat(32),
    apiKey: new Secret("omz_k_one"),
    session: new Secret("omz_s_two"),
  });
  file.profiles.set("home", { url: "https://work.example.com" });
  return file;
}

function show(profile: Profile): Record<string, string | undefined> {
  return {
    url: profile.url,
    fingerprint: profile.fingerprint,
    api_key: profile.apiKey?.expose(),
    setup_token: profile.setupToken?.expose(),
    session: profile.session?.expose(),
  };
}

/// A `Profiles` value with secrets exposed for structural comparison.
function plain(file: Profiles): unknown {
  return { current: file.current, profiles: [...file.profiles].map(([name, profile]) => [name, show(profile)]) };
}

function kindOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof ProfileError ? error.kind : `not a ProfileError: ${String(error)}`;
  }
  return undefined;
}

describe("file", () => {
  test("round_trip_keeps_every_field_and_writes_0600", () => {
    const dir = tempdir();
    const path = join(dir, "nested/omegastar-zero/profiles.toml");
    sample().saveTo(path);
    expect(plain(Profiles.loadFrom(path))).toEqual(plain(sample()));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, "nested/omegastar-zero/profiles.toml.tmp"))).toBe(false);
  });

  test("reads_the_contract_example_and_treats_empty_as_unset", () => {
    const path = join(tempdir(), "profiles.toml");
    writeFileSync(
      path,
      'current = "default"\n[profiles.default]\nurl = "https://203.0.113.7:7443"\n' +
        'fingerprint = ""\napi_key = "omz_live_x"\nsetup_token = "tok"\n',
    );
    const file = Profiles.loadFrom(path);
    const profile = file.profiles.get("default");
    expect(profile?.fingerprint).toBeUndefined();
    expect(profile?.apiKey?.expose()).toBe("omz_live_x");
    expect(profile?.setupToken?.expose()).toBe("tok");
    expect(file.current).toBe("default");
  });

  test("current_profile_and_upsert", () => {
    const file = sample();
    expect(file.currentProfile()?.url).toBe("https://203.0.113.7:7443");
    file.current = undefined;
    expect(file.currentProfile()).toBeUndefined();
    file.upsert("default", { url: "https://a.example" });
    expect(file.current as string | undefined).toBe("default");
    expect(file.currentProfile()?.url).toBe("https://a.example");
    file.upsert("home", { url: "https://b.example" });
    expect(file.profiles.size).toBe(3);
    expect(file.currentProfile()?.url).toBe("https://b.example");
  });

  test("secrets_stay_out_of_debug_output", () => {
    for (const shown of [Bun.inspect(sample()), JSON.stringify(sample().profiles.get("work")), String(new Secret("omz_k_one"))]) {
      expect(shown).not.toContain("omz_k_one");
      expect(shown).toContain("Secret(***)");
    }
  });

  test("missing_file_is_empty_and_garbage_is_an_error", () => {
    const dir = tempdir();
    expect(kindOf(() => Profiles.loadFrom(dir))).toBe("read");
    const path = join(dir, "profiles.toml");
    expect(plain(Profiles.loadFrom(path))).toEqual(plain(new Profiles()));
    writeFileSync(path, "current = [");
    expect(kindOf(() => Profiles.loadFrom(path))).toBe("parse");
  });

  test("env_overrides_win_over_the_file", () => {
    const overrides = new Overrides({
      profile: "home",
      apiKey: new Secret("omz_k_env"),
      fingerprint: "cd".repeat(32),
    });
    let resolved = sample().resolve(overrides);
    expect(resolved.name).toBe("home");
    expect(resolved.profile.url).toBe("https://work.example.com");
    expect(resolved.profile.apiKey?.expose()).toBe("omz_k_env");
    expect(resolved.profile.fingerprint).toBe("cd".repeat(32));

    const urlOnly = new Overrides({ url: "https://198.51.100.1:7443" });
    resolved = sample().resolve(urlOnly);
    expect(resolved.name).toBe("work");
    expect(resolved.profile.url).toBe("https://198.51.100.1:7443");
    expect(resolved.profile.apiKey?.expose()).toBe("omz_k_one");
    expect(resolved.profile.fingerprint).toBe("ab".repeat(32));
  });

  test("url_alone_runs_without_a_file", () => {
    const overrides = new Overrides({ url: "https://198.51.100.1:7443", apiKey: new Secret("omz_k_env") });
    const resolved = new Profiles().resolve(overrides);
    expect(resolved.name).toBe("default");
    expect(resolved.profile.url).toBe("https://198.51.100.1:7443");
    expect(resolved.profile.apiKey?.expose()).toBe("omz_k_env");
  });

  test("unknown_or_missing_profiles_are_errors", () => {
    const named = new Overrides({ profile: "nope" });
    let error: unknown;
    try {
      sample().resolve(named);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(ProfileError);
    expect((error as ProfileError).kind).toBe("unknown_profile");
    expect((error as ProfileError).name).toBe("nope");
    expect((error as ProfileError).message).toBe("no profile named nope");
    expect(kindOf(() => new Profiles().resolve(named))).toBe("unknown_profile");
    expect(kindOf(() => new Profiles().resolve(new Overrides()))).toBe("no_server");
    const blank = new Profiles();
    blank.profiles.set("default", { url: "" });
    expect(kindOf(() => blank.resolve(new Overrides()))).toBe("no_server");
  });

  // Rust's `std::env::set_var` is unsafe, so its test sets variables in a child process.
  // This test also uses a child to leave the parent's environment untouched.
  test("environment_and_default_path", () => {
    if (process.env.OMZ_PROFILE_TEST_CHILD === undefined) {
      const dir = tempdir();
      const child = Bun.spawnSync([process.execPath, "test", import.meta.path, "-t", "environment_and_default_path"], {
        env: {
          ...process.env,
          OMZ_PROFILE_TEST_CHILD: "1",
          XDG_CONFIG_HOME: dir,
          OMZ_PROFILE: "home",
          OMZ_URL: "",
          OMZ_API_KEY: "omz_k_env",
          OMZ_FINGERPRINT: "ef".repeat(32),
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      });
      expect(child.exitCode).toBe(0);
      expect(child.stderr.toString()).toContain("1 pass");
      const saved = join(dir, "omegastar-zero/profiles.toml");
      expect(plain(Profiles.loadFrom(saved))).toEqual(plain(sample()));
      return;
    }
    const overrides = Overrides.fromEnv();
    expect(overrides.profile).toBe("home");
    expect(overrides.url).toBeUndefined();
    expect(overrides.apiKey?.expose()).toBe("omz_k_env");
    expect(overrides.fingerprint).toBe("ef".repeat(32));
    const xdg = process.env.XDG_CONFIG_HOME as string;
    expect(defaultPath()).toBe(`${xdg}/omegastar-zero/profiles.toml`);
    sample().save();
    expect(plain(Profiles.load())).toEqual(plain(sample()));
  });

  test("path_prefers_an_absolute_xdg_config_home", () => {
    const cases: [string | undefined, string | undefined, string | undefined][] = [
      ["/x", "/home/a", "/x/omegastar-zero/profiles.toml"],
      ["relative", "/home/a", "/home/a/.config/omegastar-zero/profiles.toml"],
      [undefined, "/home/a", "/home/a/.config/omegastar-zero/profiles.toml"],
      ["/x", undefined, "/x/omegastar-zero/profiles.toml"],
      [undefined, undefined, undefined],
    ];
    for (const [xdg, home, expected] of cases) {
      let got: string | undefined;
      try {
        got = pathFrom(xdg, home);
      } catch (error) {
        expect((error as ProfileError).kind).toBe("no_home");
      }
      expect(got).toBe(expected);
    }
  });
});

// Golden output from Rust's `toml::to_string_pretty` (toml 1.2.3), captured from the crate.
// Each case stores `current`, profile rows, and the TOML text Rust wrote.
// A profile row is `[name, url, fingerprint?, api_key?, setup_token?, session?]`. Null means `None`.
type Row = [string, string, string | null, string | null, string | null, string | null];
const GOLDEN: [string | null, Row[], string][] = [
  [
    "work",
    [
      ["work", "https://203.0.113.7:7443", "ab".repeat(32), "omz_k_one", null, "omz_s_two"],
      ["home", "https://work.example.com", null, null, null, null],
    ],
    `current = "work"\n\n[profiles.home]\nurl = "https://work.example.com"\n\n[profiles.work]\nurl = "https://203.0.113.7:7443"\nfingerprint = "${"ab".repeat(32)}"\napi_key = "omz_k_one"\nsession = "omz_s_two"\n`,
  ],
  [null, [], "[profiles]\n"],
  ["x", [], 'current = "x"\n\n[profiles]\n'],
  [
    null,
    ["a b", "it's", 'q"uote', "back\\slash", "", "tab\there", "new\nline", "é", "x.y", "both'\"", "Zeta", "zeta", "😀", "\uffff"].map(
      (name): Row => [name, "u", null, null, null, null],
    ),
    '[profiles.""]\nurl = "u"\n\n[profiles.Zeta]\nurl = "u"\n\n[profiles."a b"]\nurl = "u"\n\n[profiles.\'back\\slash\']\nurl = "u"\n\n[profiles."both\'\\""]\nurl = "u"\n\n[profiles."it\'s"]\nurl = "u"\n\n[profiles."new\\nline"]\nurl = "u"\n\n[profiles.\'q"uote\']\nurl = "u"\n\n[profiles."tab\\there"]\nurl = "u"\n\n[profiles."x.y"]\nurl = "u"\n\n[profiles.zeta]\nurl = "u"\n\n[profiles."é"]\nurl = "u"\n\n[profiles."\uffff"]\nurl = "u"\n\n[profiles."😀"]\nurl = "u"\n',
  ],
  [
    "",
    [["default", "", "", "", "", ""]],
    'current = ""\n\n[profiles.default]\nurl = ""\nfingerprint = ""\napi_key = ""\nsetup_token = ""\nsession = ""\n',
  ],
  [
    null,
    [["v", 'say "hi"', "it's", "both ' and \"", "line1\nline2", "C:\\path"]],
    '[profiles.v]\nurl = \'say "hi"\'\nfingerprint = "it\'s"\napi_key = """both \' and """"\nsetup_token = """\nline1\nline2"""\nsession = \'C:\\path\'\n',
  ],
  [
    null,
    [["v", "\u0001\u007f\u001b", "tab\tbell\b", "cr\r\nlf", '""""x', "'''x\"\"\"\n"]],
    '[profiles.v]\nurl = "\\u0001\\u007F\\u001B"\nfingerprint = "tab\\tbell\\b"\napi_key = """\ncr\\r\nlf"""\nsetup_token = \'""""x\'\nsession = """\n\'\'\'x""\\"\n"""\n',
  ],
  [
    null,
    [["v", '\\\n"""""', "''' and \"\"\" and \\", "a\"\"b''c\nd", "\n", '"\n']],
    '[profiles.v]\nurl = \'\'\'\n\\\n"""""\'\'\'\nfingerprint = "\'\'\' and \\"\\"\\" and \\\\"\napi_key = """\na""b\'\'c\nd"""\nsetup_token = """\n\n"""\nsession = """\n"\n"""\n',
  ],
];

/// The values of a file as reading gives them: blank fields are absent, secrets exposed, names in order.
function blankless(text: string | undefined): string | undefined {
  return text === "" ? undefined : text;
}

function valuesOf(file: Profiles): unknown {
  const blank = blankless;
  return {
    current: file.current,
    profiles: [...file.profiles].map(([name, p]) => [
      name,
      p.url,
      blank(p.fingerprint),
      blank(p.apiKey?.expose()),
      blank(p.setupToken?.expose()),
      blank(p.session?.expose()),
    ]),
  };
}

function fromRows(current: string | null, rows: Row[]): Profiles {
  const file = new Profiles(current === null ? {} : { current });
  for (const [name, url, fingerprint, apiKey, setupToken, session] of rows) {
    const profile: Profile = { url };
    if (fingerprint !== null) profile.fingerprint = fingerprint;
    if (apiKey !== null) profile.apiKey = new Secret(apiKey);
    if (setupToken !== null) profile.setupToken = new Secret(setupToken);
    if (session !== null) profile.session = new Secret(session);
    file.profiles.set(name, profile);
  }
  return file;
}

describe("toml layout", () => {
  test("writes_what_reads_back_and_reads_what_rust_wrote", () => {
    // These TOML files are output from toml 1.2.3 and represent v0.2.5 files.
    // Core's writer may use a different layout, so both directions are checked by their parsed values.
    const dir = tempdir();
    GOLDEN.forEach(([current, rows, rustText], i) => {
      const want = fromRows(current, rows);
      const path = join(dir, `golden-${i}.toml`);
      want.saveTo(path);
      expect([i, valuesOf(Profiles.loadFrom(path))]).toEqual([i, valuesOf(want)]);
      writeFileSync(path, rustText);
      expect([i, valuesOf(Profiles.loadFrom(path))]).toEqual([i, valuesOf(want)]);
    });
  });


  test("reads_back_what_the_rust_toml_crate_writes", () => {
    const dir = tempdir();
    GOLDEN.forEach(([current, rows, text], i) => {
      const path = join(dir, `back-${i}.toml`);
      writeFileSync(path, text);
      // Reading drops empty values, as `blank` does.
      const blanked = rows.map((row): Row => [row[0], row[1], ...row.slice(2).map((v) => (v === "" ? null : v))] as Row);
      expect(plain(Profiles.loadFrom(path))).toEqual(plain(fromRows(current, blanked)));
    });
  });

  test("profiles_iterate_in_byte_order_like_a_btreemap", () => {
    const file = new Profiles();
    for (const name of ["😀", "b", "\uffff", "a", "B", "é"]) file.profiles.set(name, { url: "u" });
    expect([...file.profiles.keys()]).toEqual(["B", "a", "b", "é", "\uffff", "😀"]);
    file.upsert("A", { url: "v" });
    expect([...file.profiles.keys()][0]).toBe("A");
  });

  test("serde_types_and_unknown_keys", () => {
    const dir = tempdir();
    const read = (text: string): Profiles | string => {
      const path = join(dir, "types.toml");
      writeFileSync(path, text);
      try {
        return Profiles.loadFrom(path);
      } catch (error) {
        return (error as ProfileError).kind;
      }
    };
    // Unknown keys of any type are ignored; missing ones take their defaults.
    const loose = read('extra = 1979-05-27\n[x]\ny = [1, "a"]\n[profiles.a]\nother = { b = 1 }\n');
    expect(loose).toBeInstanceOf(Profiles);
    expect((loose as Profiles).profiles.get("a")).toEqual({ url: "" });
    // Wrong types are parse errors.
    for (const bad of [
      "current = 5",
      "current = 1979-05-27T07:32:00Z",
      "profiles = []",
      "profiles = 1979-05-27",
      "[[profiles]]\nurl = 'x'",
      "profiles = { a = 1 }",
      "[profiles.a]\nurl = 5",
      "[profiles.a]\nurl = 1979-05-27",
      "[profiles.a]\nfingerprint = true",
      "[profiles.a]\nsession = {}",
      '[profiles.a]\nurl = "x"\n[profiles.a]\nurl = "y"',
    ]) {
      expect(read(bad)).toBe("parse");
    }
    // The toml crate hands serde a date-time as a one-key map: in the place of a profile it is an empty one.
    const dated = read("profiles = { a = 1979-05-27 }");
    expect((dated as Profiles).profiles.get("a")).toEqual({ url: "" });
    // A profile may be called anything, `__proto__` included.
    const odd = read('[profiles.__proto__]\nurl = "x"\n[profiles."a.b"]\nurl = "y"');
    expect([...(odd as Profiles).profiles.keys()]).toEqual(["__proto__", "a.b"]);
    expect(({} as Record<string, unknown>).url).toBeUndefined();
    // Invalid UTF-8 is a read error, as `fs::read_to_string` makes it.
    const path = join(dir, "latin1.toml");
    writeFileSync(path, Buffer.from([0x63, 0x3d, 0x22, 0xff, 0x22]));
    expect(kindOf(() => Profiles.loadFrom(path))).toBe("read");
  });

  test("save_replaces_the_file_through_a_temp_file", () => {
    const dir = tempdir();
    mkdirSync(join(dir, "d"));
    const path = join(dir, "d", "profiles.toml");
    writeFileSync(path, "old");
    sample().saveTo(path);
    expect(readFileSync(path, "utf8")).toStartWith('current = "work"\n');
    expect(existsSync(`${path}.tmp`)).toBe(false);
    expect(kindOf(() => sample().saveTo(join(dir, "d", "profiles.toml", "inside")))).toBe("write");
  });
});

/// Inputs rejected by `toml::from_str::<Profiles>` (toml 1.2.3, serde 1.0.230) must produce a `parse` error.
/// The cause text comes from the library and is not asserted.
const TOML_ERRORS: string[] = [
  "current = [",
  "profiles = 5",
  "current = { a = 1",
  "current = \"abc",
  "current = '''x",
  "cur rent = \"x\"",
  "current",
  "current = \"a\"\ncurrent = \"b\"",
  "[profiles.a]\nurl = \"x\"\nurl = \"y\"",
  "[profiles.a]\n[profiles.a]",
  "[profiles\nurl = \"x\"",
  "current = 5",
  "current = [1]",
  "profiles = \"x\"",
  "[profiles.a]\nurl = 5",
  "[profiles.a]\nfingerprint = 5",
  "[profiles.a]\napi_key = true",
  "[profiles.a]\nsetup_token = []",
  "[profiles.a]\nsession = {}",
  "[profiles]\na = 5",
  "[profiles]\na = [{url = \"x\"}]",
  "current = 1979-05-27",
  "current = \"\\q\"",
  "current = @",
  "profiles.a = { url = 8 }",
  "current = 1.5",
  "current = \"x\" \"y\"",
];

describe("toml errors", () => {
  test("malformed_files_are_parse_errors", () => {
    // TOML 1.2.3 rejects every input here, including the CLI goldens `current = [` and `profiles = 5`.
    // Each must still be a parse error. smol-toml or zod supplies the cause text.
    const dir = tempdir();
    const path = join(dir, "profiles.toml");
    for (const text of [...TOML_ERRORS, "current = [\n", "profiles = 5\n"]) {
      writeFileSync(path, text);
      let error: unknown;
      try {
        Profiles.loadFrom(path);
      } catch (thrown) {
        error = thrown;
      }
      expect(error).toBeInstanceOf(ProfileError);
      expect([text, (error as ProfileError).kind, (error as ProfileError).message]).toEqual([text, "parse", `invalid profile file ${path}`]);
      expect([text, (error as Error).cause instanceof Error]).toEqual([text, true]);
    }
  });

  test("a_file_of_the_wrong_shape_says_why_in_one_readable_line", () => {
    const dir = tempdir();
    const path = join(dir, "profiles.toml");
    writeFileSync(path, "profiles = 5\n");
    let error: unknown;
    try {
      Profiles.loadFrom(path);
    } catch (thrown) {
      error = thrown;
    }
    expect((error as ProfileError).kind).toBe("parse");
    const cause = (error as Error).cause as Error;
    expect(cause.message.startsWith("[")).toBe(false);
    expect(cause.message).toContain("profiles");
  });

  test("loose_values_read_as_serde_reads_them", () => {
    const dir = tempdir();
    const path = join(dir, "profiles.toml");
    writeFileSync(
      path,
      'current = "work"\n[profiles.work]\nurl = "https://w"\nfingerprint = ""\napi_key = "k"\nsetup_token = ""\nextra = [1, 2.5]\n' +
        "unknown = 99999999999999999999\n[profiles.d]\nx = 1979-05-27T07:32:00Z\n",
    );
    const file = Profiles.loadFrom(path);
    expect(plain(file)).toEqual({
      current: "work",
      profiles: [
        ["d", show({ url: "" })],
        ["work", show({ url: "https://w", apiKey: new Secret("k") })],
      ],
    });
  });
});
