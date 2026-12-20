import { describe, expect, test } from "bun:test";

import { emptyContext, fingerprintForms, normalizeText, normalizeVersion, type NormalizeContext } from "./lib/normalize.ts";

const ctx = (extra: Partial<NormalizeContext> = {}): NormalizeContext => ({ ...emptyContext(), versions: ["0.2.5", "0.3.0"], ...extra });
const sentence = (v: string) => `omzero 9.9.9 is out; this one is ${v}. Run \`omzero self-update\` to install it.\n`;

describe("CLI normalization (golden/cli/README.md)", () => {
  test("rule 1: the case's scratch paths", () => {
    const c = ctx({ paths: [["/s/x/config", "<config>"], ["/s/x/home", "<home>"]] });
    expect(normalizeText("/s/x/config/omegastar-zero/profiles.toml and /s/x/home/.cache", c)).toBe("<config>/omegastar-zero/profiles.toml and <home>/.cache");
  });

  test("rule 2: server values, the fingerprint in every spelling", () => {
    const fp = "e1".repeat(32);
    const c = ctx({
      server: [
        ["omz_k_secret", "<api_key>"],
        ["/srv/omz/server.toml", "<server_config>"],
        ["/srv/omz/data", "<server_data>"],
        ["https://127.0.0.1:8443", "<url>"],
        ...fingerprintForms(fp).map((f): [string, string] => [f, "<fingerprint>"]),
      ],
    });
    const upper = Array.from({ length: 32 }, () => "E1").join(":");
    expect(normalizeText(`key omz_k_secret at https://127.0.0.1:8443/api pin ${fp} ${upper} ${upper.toLowerCase()}`, c)).toBe(
      "key <api_key> at <url>/api pin <fingerprint> <fingerprint> <fingerprint>",
    );
    expect(normalizeText("config /srv/omz/server.toml, data /srv/omz/data/x", c)).toBe("config <server_config>, data <server_data>/x");
    // Without a server context nothing changes.
    expect(normalizeText(`pin ${fp}`, ctx())).toBe(`pin ${fp}`);
  });

  test("rule 3: database, PostgreSQL version and IPv4 addresses, live-call cases only", () => {
    const text = "db parity_live (parity_live_x) on PostgreSQL 16.11 at 10.9.8.7, 127.0.0.1, 0.0.0.0, 192.0.2.4, 198.51.100.1, 203.0.113.9, 10.1.2.3";
    expect(normalizeText(text, ctx({ liveCall: { database: "parity_live" } }))).toBe(
      "db <database> (parity_live_x) on PostgreSQL <pg_version> at <ip>, 127.0.0.1, 0.0.0.0, 192.0.2.4, 198.51.100.1, 203.0.113.9, <ip>",
    );
    expect(normalizeText(text, ctx())).toBe(text);
  });

  test("rule 4: fixture values, before the uuid rule, longest first; nothing without fixtures", () => {
    const person = "0193f1d2-7c4e-7a1b-9f00-123456789abc";
    const c = ctx({ fixtures: [[`${person}-x`, "<fixture:long_id>"], [person, "<fixture:person_id>"], ["dl1pz1s3t6a5c6psdynhig4n", "<fixture:task_id>"]] });
    expect(normalizeText(`${person} ${person}-x dl1pz1s3t6a5c6psdynhig4n`, c)).toBe("<fixture:person_id> <fixture:long_id> <fixture:task_id>");
    expect(normalizeText(`${person} dl1pz1s3t6a5c6psdynhig4n`, ctx())).toBe("<uuid> dl1pz1s3t6a5c6psdynhig4n");
  });

  test("rules 5 and 6: uuids and RFC 3339 timestamps", () => {
    expect(normalizeText("id 0193F1D2-7c4e-7a1b-9f00-123456789abc", ctx())).toBe("id <uuid>");
    for (const t of ["2026-12-19T19:41:02Z", "2026-12-19T19:41:02.123456Z", "2026-12-19T19:41:02.1+01:00", "2026-12-19 19:41:02", "2026-12-19T19:41:02+0100"]) {
      expect(normalizeText(`at ${t}.`, ctx())).toBe("at <timestamp>.");
    }
  });

  test("rule 7: the version, not part of a longer version; a sentence-ending dot after it is fine", () => {
    expect(normalizeText("omzero 0.3.0\nomzero v0.2.5 (bun 1.4.3)\n", ctx())).toBe("omzero <version>\nomzero v<version> (bun 1.4.3)\n");
    expect(normalizeText("10.2.5 0.2.50 0.2.5.1 1.0.2.5 0.2.5-rc x0.2.5", ctx())).toBe("10.2.5 0.2.50 0.2.5.1 1.0.2.5 <version>-rc x<version>");
    expect(normalizeText(sentence("0.2.5"), ctx())).toBe(sentence("<version>"));
    expect(normalizeText(sentence("0.3.0"), ctx())).toBe(sentence("<version>"));
  });

  test("rules run in order: a uuid inside a scratch path is the path's", () => {
    const c = ctx({ paths: [["/s/0193f1d2-7c4e-7a1b-9f00-123456789abc/home", "<home>"]] });
    expect(normalizeText("/s/0193f1d2-7c4e-7a1b-9f00-123456789abc/home/x", c)).toBe("<home>/x");
  });

  test("normalization is idempotent on normalized text", () => {
    const once = normalizeText("omzero 0.3.0 at 2026-12-19T19:41:02Z id 0193f1d2-7c4e-7a1b-9f00-123456789abc", ctx());
    expect(normalizeText(once, ctx())).toBe(once);
  });
});

describe("JSON normalization (golden/NORMALIZE.md)", () => {
  test("whole strings only", () => {
    expect(normalizeVersion("0.3.0", { versions: ["0.3.0"] })).toBe("<version>");
    expect(normalizeVersion("v0.3.0", { versions: ["0.3.0"] })).toBe("v0.3.0");
  });
});
