import { describe, expect, mock, test } from "bun:test";

import { f64, OmzError, settings } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";

// peers.ts calls into the identity, people, vault, chat and notify modules; `moved` needs none of them, so
// they are stubbed while those modules are ported elsewhere.
for (const [path, exports] of [
  ["../chat/index.ts", { bootstrap: () => Promise.resolve() }],
  ["../vault/index.ts", { bootstrap: () => Promise.resolve() }],
  ["../people/index.ts", { createPerson: () => Promise.resolve({ id: "" }) }],
  ["../notify/index.ts", { bouncer: { zulipEnv: () => Promise.resolve([]) } }],
  [
    "../identity/index.ts",
    {
      bootstrap: () => Promise.resolve(),
      configureGoogle: () => Promise.resolve(),
      createApiKey: () => Promise.resolve({ id: "", token: "" }),
      createSession: () => Promise.resolve(""),
      PUBLIC_URL_SETTING: "access.public_url",
      reconfigure: () => Promise.resolve(),
      setPublicUrl: () => Promise.resolve(),
    },
  ],
] as const) {
  if (!(await Bun.file(new URL(path, import.meta.url)).exists())) {
    void mock.module(path, () => exports);
  }
}

const { followPublicUrl, moved } = await import("./peers.ts");

describe("peers", () => {
  test("the public url moved only when it differs", () => {
    const url = "https://203.0.113.7:7443";
    expect(moved(url, url)).toBe(false);
    expect(moved("https://203.0.113.7:7443/", url)).toBe(false);
    expect(moved("https://198.51.100.9:7443", url)).toBe(true);
    expect(moved(undefined, url)).toBe(true);
  });

  // The stored public URL is read with `settings::get::<String>` (`serde_json::from_value`).
  // A stored number, including `1.0`, is refused with a `json` error (500 `internal_error`).
  // No value is changed.
  test("a stored public url that is not a string is refused", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const app = testState([]);
    try {
      await app.attachDb(await temp.connect());
      const url = "https://203.0.113.7:7443";
      await settings.set(app.db().sql, "access.public_url", f64(1));
      const refused = await followPublicUrl(app, url).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(OmzError);
      expect((refused as OmzError).kind).toBe("json");
      expect((refused as OmzError).status()).toBe(500);
      expect((refused as OmzError).body().error.code).toBe("internal_error");
      expect((refused as OmzError).cause).toBeInstanceOf(Error);
      expect(await settings.get(app.db().sql, "access.public_url")).toEqual(f64(1));
      // The same URL, trailing slash aside, changes nothing.
      await settings.set(app.db().sql, "access.public_url", `${url}/`);
      await followPublicUrl(app, url);
      expect(await settings.get(app.db().sql, "access.public_url")).toBe(`${url}/`);
    } finally {
      await app.dbIfAttached()?.close(0);
      await temp.drop();
    }
  }, 30_000);
});
