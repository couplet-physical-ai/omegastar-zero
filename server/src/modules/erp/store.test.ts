import { describe, expect, test } from "bun:test";

import { OmzError, settings } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { decrypt, encrypt } from "./crypto.ts";
import { ENGINE_SETTING, engineDefault, load, notInstalled, save, seal, secrets, secretsGenerate, update } from "./store.ts";

// Not Rust tests: the engine state and its sealed secrets round trip through `omz.settings`.
describe("store", () => {
  test("the engine state and its secrets round trip", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const state = testState([]);
    await state.attachDb(await temp.connect());
    try {
      expect(await load(state)).toEqual(engineDefault());
      await expect(secrets(state, engineDefault())).rejects.toEqual(notInstalled());

      const generated = secretsGenerate();
      expect(generated.service_key).toBeNull();
      const sealed = await seal(state, generated);
      const stored = await update(state, (engine) => {
        engine.phase = "installed";
        engine.enabled = true;
        engine.company = { name: "Example Works", abbr: null, currency: "EUR", country: null, timezone: null };
        engine.installed_at = "2026-12-19T10:00:00.123456Z";
        engine.secrets = sealed;
      });
      const loaded = await load(state);
      expect(loaded).toEqual(stored);
      expect(await secrets(state, loaded)).toEqual(generated);

      // One key, made once and kept.
      const key = await settings.get(state.db().pool(), "erp.encryption_key");
      expect(typeof key).toBe("string");
      const plain = new TextEncoder().encode("key:secret");
      expect(new TextDecoder().decode(await decrypt(state, await encrypt(state, plain)))).toBe("key:secret");
      expect(await settings.get(state.db().pool(), "erp.encryption_key")).toBe(key as string);

      // A setting serde could not read fails as it did.
      await settings.set(state.db().pool(), ENGINE_SETTING, { enabled: true });
      const error = await load(state).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(OmzError);
      expect((error as OmzError).status()).toBe(500);

      await save(state, engineDefault());
      expect(await load(state)).toEqual(engineDefault());

      // An engine Rust wrote: `upstream` and `image` left out, the time with chrono's own digits, nulls kept.
      await state.db().pool().unsafe("UPDATE omz.settings SET value = $1::text::jsonb WHERE key = $2", [
        '{"phase": "installed", "enabled": true, "step": null, "error": null, "company": {"name": "Example Works",' +
          ' "abbr": null, "currency": "EUR", "country": null, "timezone": null}, "url": null,' +
          ' "installed_at": "2026-12-19T10:00:00.123456789Z", "secrets": null}',
        ENGINE_SETTING,
      ]);
      const written = await load(state);
      expect(written.upstream).toBeNull();
      expect(written.installed_at).toBe("2026-12-19T10:00:00.123456789Z");
      expect(written.company).toEqual({ name: "Example Works", abbr: null, currency: "EUR", country: null, timezone: null });
      // An unknown phase is serde's error, a 500.
      await settings.set(state.db().pool(), ENGINE_SETTING, { phase: "paused", enabled: true });
      expect(((await load(state).catch((e: unknown) => e)) as OmzError).status()).toBe(500);

      // `settings::get::<String>` of the key: a stored number (even 1.0) is no string.
      await state.db().pool().unsafe("UPDATE omz.settings SET value = '1.0'::jsonb WHERE key = 'erp.encryption_key'", []);
      const keyError = await encrypt(state, plain).catch((e: unknown) => e);
      expect(keyError).toBeInstanceOf(OmzError);
      expect((keyError as OmzError).status()).toBe(500);
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });
});
