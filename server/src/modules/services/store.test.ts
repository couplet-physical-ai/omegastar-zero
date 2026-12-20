// The tests also check that rows, secrets and the signing key written by the Rust server read back unchanged
// (skipped without OMZ_TEST_DATABASE_URL).
// The full database-level suite is ported separately.

import { describe, expect, spyOn, test } from "bun:test";

import { type AppState, audit, jsonText, ModuleState, parseJson, SerdeError, settings } from "../../core/index.ts";
import { spec as testSpec, TempDb, testState } from "../../core/testing.ts";
import { fromValue, type Manifest } from "./manifest.ts";
import { MIGRATOR } from "./migrations/index.ts";
import * as store from "./store.ts";
import { type Status, statusAsStr, statusParse } from "./store.ts";
import { signer } from "./token.ts";

/** `readSource` of the JSON `json`, or `null` where serde failed. */
function readSourceOrNull(json: string): store.Source | null {
  try {
    return store.readSource(parseJson(json));
  } catch {
    return null;
  }
}

describe("store", () => {
  test("statuses_read_back_as_written", () => {
    for (const status of ["installing", "running", "unhealthy", "stopped", "failed"] as Status[]) {
      expect(statusParse(statusAsStr(status))).toBe(status);
    }
    expect(statusParse("unknown")).toBe("failed");
  });

  test("sources read as serde's adjacently tagged enum", () => {
    expect(readSourceOrNull('{"kind":"inline"}')).toEqual({ kind: "inline" });
    expect(readSourceOrNull('{"kind":"inline","value":null}')).toEqual({ kind: "inline" });
    expect(readSourceOrNull('{"value":"https://e.com/m.json","kind":"url","other":1}')).toEqual({
      kind: "url",
      value: "https://e.com/m.json",
    });
    expect(readSourceOrNull('{"kind":"image","value":"ghcr.io/a/b:1"}')).toEqual({ kind: "image", value: "ghcr.io/a/b:1" });
    expect(readSourceOrNull('{"kind":"inline","value":1}')).toBeNull();
    expect(readSourceOrNull('{"kind":"url"}')).toBeNull();
    expect(readSourceOrNull('{"kind":"file","value":"x"}')).toBeNull();
    // Refused: a `url` without its value, an `inline` with one.
    expect(() => store.readSource(parseJson('{"kind":"url"}'))).toThrow(SerdeError);
    expect(() => store.readSource(parseJson('{"kind":"inline","value":1}'))).toThrow(SerdeError);
    expect(store.serializeSource(store.Source.Inline)).toEqual({ kind: "inline" });
    expect(jsonText(store.serializeSource(store.Source.Image("i")))).toBe('{"kind":"image","value":"i"}');
  });
});

async function withState(run: (state: AppState) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) return;
  const state = testState([{ ...testSpec("services", true), migrations: MIGRATOR }]);
  try {
    await state.attachDb(await temp.connect());
    await run(state);
  } finally {
    await state.dbIfAttached()?.close();
    await temp.drop();
  }
}

function manifest(id: string): Manifest {
  return fromValue({
    id,
    name: "Svc",
    version: "1.0.0",
    runtime: { binary: "/nonexistent/svc", health: "/healthz" },
    api: { openapi: "/openapi.json" },
    database: true,
  });
}

const RUST_SERVER_KEY = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";

describe("store on the database", () => {
  test("a secret sealed by the Rust server reads back", async () => {
    await withState(async (state) => {
      const sql = state.db().pool();
      await settings.set(sql, "services.secret_key", RUST_SERVER_KEY);
      await sql.unsafe("INSERT INTO omz.services_secrets (module, name, value) VALUES ($1, $2, $3)", [
        "hello",
        "OMZ_DB_PASSWORD",
        Buffer.from("0303030303030303030303034d8bcd773f5a6c2efd3124376bab55e7fd679629db426e", "hex"),
      ]);
      expect(await store.secret(state, "hello", store.DB_PASSWORD)).toBe("hunter2");
      expect(await store.ensureSecret(state, "hello", store.DB_PASSWORD)).toBe("hunter2");
      expect(await store.secret(state, "hello", "MISSING")).toBeNull();
      const made = await store.ensureSecret(state, "hello", "SIGNING_KEY");
      expect(made).toMatch(/^[0-9a-f]{64}$/);
      expect(await store.secret(state, "hello", "SIGNING_KEY")).toBe(made);
      await store.putSecret(state, "hello", "SIGNING_KEY", "it's");
      expect(await store.secret(state, "hello", "SIGNING_KEY")).toBe("it's");
      // `String::from_utf8_lossy` keeps a leading BOM.
      await store.putSecret(state, "hello", "BOM", "\uFEFFx");
      expect(await store.secret(state, "hello", "BOM")).toBe("\uFEFFx");
      await store.deleteSecret(sql, "hello", "SIGNING_KEY");
      expect(await store.secret(state, "hello", "SIGNING_KEY")).toBeNull();
      await store.purgeSecrets(sql, "hello");
      expect(await store.secret(state, "hello", store.DB_PASSWORD)).toBeNull();
      expect(await settings.get(sql, "services.secret_key")).toBe(RUST_SERVER_KEY);
    });
  });

  test("the signing key stored by the Rust server is the one that signs", async () => {
    await withState(async (state) => {
      const sql = state.db().pool();
      await settings.set(sql, "services.secret_key", RUST_SERVER_KEY);
      await settings.set(sql, "services.actor_key", {"kid":"x","sealed":"BQUFBQUFBQUFBQUF0qCFKdCtejXjXDgAgU+NlHPIMul3Bjx8AV+qUw3lzpCCS9VaWHrgaxYyvdDeL+FVFhNX5eHNvSYMdlqIBXDaiASKWHslXMa/s6au7XaLftTffzAV7VC7TMukQocwfuXU4zEx"});
      const key = await signer(state);
      expect(key.jwks()).toEqual({"keys":[{"alg":"EdDSA","crv":"Ed25519","kid":"65dee9469e2f962a","kty":"OKP","use":"sig","x":"0iP5ZfBBc_-FNDBBXS6Vco2SXWEtBH5sScYVRgvOejE"}]} as never);
      expect(await signer(state)).toBe(key);
    });
  });

  test("a new signing key is stored sealed and loads again", async () => {
    await withState(async (state) => {
      const key = await signer(state);
      const stored = await settings.get<{ kid: string; sealed: string }>(state.db().pool(), "services.actor_key");
      expect(stored?.kid).toBe(key.kid);
      expect(stored?.sealed).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    });
  });

  test("rows save, read and change as in Rust", async () => {
    await withState(async (state) => {
      const sql = state.db().pool();
      expect(await store.find(sql, "hello")).toBeNull();
      await expect(store.get(sql, "hello")).rejects.toThrow();
      await store.save(sql, manifest("hello"), store.Source.Url("https://example.com/m.json"), 17001, {
        kind: "own",
        role: "omz_svc_hello_abc123",
      });
      await store.save(sql, manifest("aaa"), store.Source.Inline, 17002, null);
      let row = await store.get(sql, "hello");
      expect(row.source).toEqual({ kind: "url", value: "https://example.com/m.json" });
      expect(store.rowStatus(row)).toBe("installing");
      expect(store.rowPort(row)).toBe(17001);
      expect(store.rowAccess(row)).toEqual({ kind: "own", role: "omz_svc_hello_abc123" });
      expect(store.rowAccess(await store.get(sql, "aaa"))).toEqual({ kind: "shared" });
      expect(row.openapi).toBeNull();
      expect(row.installed_at).toMatch(/Z$/);
      const [source] = await sql.unsafe("SELECT source::text AS s FROM omz.services_modules WHERE id = 'aaa'");
      expect(source?.["s"]).toBe('{"kind": "inline"}');
      expect((await store.all(sql)).map((r) => r.id)).toEqual(["aaa", "hello"]);
      expect((await store.ports(sql)).toSorted()).toEqual([17001, 17002]);
      expect((await store.owning(sql, "/api/v1/hello/greet"))?.id).toBe("hello");
      expect((await store.owning(sql, "/api/v1/hello"))?.id).toBe("hello");
      expect(await store.owning(sql, "/healthz")).toBeNull();
      await store.setStatus(sql, "hello", "running", "ok");
      await store.setEnabled(sql, "hello", ModuleState.from(false));
      await store.setOpenapi(sql, "hello", { openapi: "3.1.0", n: 1.5 });
      const user = "019b3a2e-0000-7000-8000-000000000001";
      const tokenKey = "019b3a2e-0000-7000-8000-000000000002";
      await store.setIdentity(sql, "hello", user, tokenKey);
      const position = audit.legacyPosition(tokenKey);
      await store.setPosition(sql, "hello", position, tokenKey);
      row = await store.get(sql, "hello");
      expect(store.rowStatus(row)).toBe("running");
      expect(row.detail).toBe("ok");
      expect(row.enabled).toBe(false);
      expect(JSON.stringify(row.openapi)).toBe('{"n":1.5,"openapi":"3.1.0"}');
      expect([row.service_user, row.token_key, row.events_position, row.events_cursor]).toEqual([
        user,
        tokenKey,
        position,
        tokenKey,
      ]);
      await store.del(sql, "hello");
      expect(await store.find(sql, "hello")).toBeNull();
    });
  });

  // One row that does not decode, such as a manifest another release wrote, used to make `all` throw.
  // That stopped the health checks, events and permissions of every module.
  test("a row that does not decode is left out of all with one warning", async () => {
    await withState(async (state) => {
      const sql = state.db().pool();
      await store.save(sql, manifest("aaa"), store.Source.Inline, 17001, null);
      await store.save(sql, manifest("unreadable"), store.Source.Inline, 17002, null);
      const lines: string[] = [];
      const spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
        lines.push(String(chunk));
        return true;
      });
      const warned = (): string[] => lines.filter((line) => line.includes("module=unreadable"));
      const breakIt = (): Promise<unknown> =>
        sql.unsafe(
          "UPDATE omz.services_modules SET manifest = jsonb_set(manifest, '{runtime,port}', '3000.0'::jsonb) " +
            "WHERE id = 'unreadable'",
        );
      try {
        await breakIt();
        expect((await store.all(sql)).map((row) => row.id)).toEqual(["aaa"]);
        expect((await store.all(sql)).map((row) => row.id)).toEqual(["aaa"]);
        expect(warned().length, "once, not every round").toBe(1);
        expect(warned()[0]).toContain("WARN");
        await expect(store.get(sql, "unreadable")).rejects.toThrow("database error");
        await sql.unsafe(
          "UPDATE omz.services_modules SET manifest = jsonb_set(manifest, '{runtime,port}', '3000'::jsonb) " +
            "WHERE id = 'unreadable'",
        );
        expect((await store.all(sql)).map((row) => row.id)).toEqual(["aaa", "unreadable"]);
        await breakIt();
        expect((await store.all(sql)).map((row) => row.id)).toEqual(["aaa"]);
        expect(warned().length, "again once it broke again").toBe(2);
      } finally {
        spy.mockRestore();
      }
    });
  });

  // Each proxied request read the module's whole row, its API document included, and decoded its manifest.
  // With a 1 MB document that took about 17 ms of each request.
  test("the proxy's lookup reads no API document and decodes a manifest again only once it changed", async () => {
    await withState(async (state) => {
      const sql = state.db().pool();
      await store.save(sql, manifest("lookup"), store.Source.Inline, 17001, null);
      await store.setOpenapi(sql, "lookup", { openapi: "3.1.0", paths: {}, padding: "x".repeat(1 << 20) });
      // The pool, keeping every row the lookups answer.
      const answers: Record<string, unknown>[] = [];
      const recording = {
        unsafe: async (text: string, params: never[]) => {
          const rows = await sql.unsafe(text, params);
          answers.push(...rows);
          return rows;
        },
      } as never;
      const first = await store.owning(recording, "/api/v1/lookup/greet");
      const second = await store.owning(recording, "/api/v1/lookup/greet");
      expect([first?.id, first?.enabled, first === null ? 0 : store.rowPort(first)]).toEqual(["lookup", true, 17001]);
      expect(JSON.stringify(answers).length, "the API document stays in the database").toBeLessThan(10_000);
      expect(answers.map((answer) => answer["manifest"] === null)).toEqual([false, true]);
      expect(second?.manifest, "the manifest decoded the first time").toBe(first?.manifest);
      // A change shows at the next lookup, wherever it was made.
      await sql.unsafe(
        "UPDATE omz.services_modules SET manifest = jsonb_set(manifest, '{version}', '\"2.0.0\"') WHERE id = 'lookup'",
      );
      expect((await store.owning(sql, "/api/v1/lookup/greet"))?.manifest.version).toBe("2.0.0");
      await store.setEnabled(sql, "lookup", ModuleState.from(false));
      expect((await store.owning(sql, "/api/v1/lookup"))?.enabled).toBe(false);
      // The background rounds read the rows without their API documents too.
      expect((await store.lean(sql)).map((row) => [row.id, "openapi" in row])).toEqual([["lookup", false]]);
      // The health checks only learn whether a module has its document.
      await store.save(sql, manifest("bare"), store.Source.Inline, 17002, null);
      answers.length = 0;
      const checked = await store.checked(recording);
      expect(checked.map((row) => [row.id, "openapi" in row, row.has_openapi])).toEqual([
        ["bare", false, false],
        ["lookup", false, true],
      ]);
      expect(JSON.stringify(answers).length, "the API document stays in the database").toBeLessThan(10_000);
      await store.del(sql, "bare");
      await store.del(sql, "lookup");
      expect(await store.owning(sql, "/api/v1/lookup/greet")).toBeNull();
    });
  });

  test("stored manifests and documents keep serde_json's numbers", async () => {
    await withState(async (state) => {
      const sql = state.db().pool();
      await store.save(sql, manifest("hello"), store.Source.Inline, 17001, null);
      await store.setOpenapi(sql, "hello", parseJson('{"openapi":"3.1.0","x":{"min":1.0,"big":12345678901234567890}}'));
      const row = await store.get(sql, "hello");
      expect(jsonText(row.openapi)).toBe('{"openapi":"3.1.0","x":{"big":12345678901234567890,"min":1.0}}');
      // A port stored as a float is the wrong type for the u16, as serde_json said.
      await sql.unsafe(
        "UPDATE omz.services_modules SET manifest = jsonb_set(manifest, '{runtime,port}', '3000.0'::jsonb) WHERE id = 'hello'",
      );
      const failed = await store.get(sql, "hello").then(
        () => null,
        (error: unknown) => error as Error,
      );
      expect(failed?.message).toBe("database error");
      expect(failed?.cause).toBeInstanceOf(SerdeError);
      await sql.unsafe(
        "UPDATE omz.services_modules SET manifest = jsonb_set(manifest, '{runtime,port}', '3000'::jsonb) WHERE id = 'hello'",
      );
      expect((await store.get(sql, "hello")).manifest.runtime.port).toBe(3000);
    });
  });
});
