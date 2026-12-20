import { describe, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Actor, f64, newId, nowTimestamp, OmzError } from "../../../core/index.ts";
import { TempDb, testState } from "../../../core/testing.ts";

// testing.ts stands in for the modules other threads port; the code under test is imported after it.
await import("../testing.ts");

const HERE = dirname(fileURLToPath(import.meta.url));
if (!existsSync(resolve(HERE, "../../notify/index.ts"))) {
  // `omz_notify`'s `Kind` and `Notification::new` over testing.ts's stand-in, until the notify module is in this tree.
  const notify = "../../notify/index.ts"; // not a literal, so the type checker does not look for it
  const standIn = (await import(notify)) as Record<string, unknown>;
  void mock.module(notify, () => ({
    ...standIn,
    Kind: { ServerUpdate: "server.update" },
    Notification: {
      new: (kind: string, title: string, body: string, url: string) => ({
        kind,
        title,
        subtitle: null,
        body,
        url,
        actor: null,
        thread: null,
        category: null,
        chat: null,
        data: null,
      }),
    },
  }));
}

const {
  Checked,
  SettingsChange,
  UpdateSettings,
  NaiveTime,
  audit,
  loadChecked,
  loadSettings,
  notice,
  parseWindow,
  requester,
  saveChecked,
  saveSettings,
  system,
} = await import("./store.ts");

function invalidField(run: () => unknown, field: string): boolean {
  try {
    run();
  } catch (error) {
    return error instanceof OmzError && error.kind === "invalid" && error.fields !== undefined && field in error.fields;
  }
  return false;
}

describe("update store", () => {
  test("a check from another source is forgotten", () => {
    const checked = {
      at: nowTimestamp(),
      release: null,
      error: "no answer",
      notified: "0.2.6",
      auto_tried: null,
      source: "file:///srv/mirror",
    };
    expect(Checked.keptFor(structuredClone(checked), "file:///srv/mirror")).toEqual(checked);
    const other = Checked.keptFor(structuredClone(checked), "GitHub Releases");
    expect([other.at, other.error, other.source]).toEqual([null, null, null]);
    // Admins are not told twice.
    expect(other.notified).toBe("0.2.6");
    expect(Checked.keptFor(Checked.default(), "GitHub Releases")).toEqual(Checked.default());
  });

  test("the window is a 24 hour time", () => {
    expect(parseWindow("03:00")).toEqual(NaiveTime.fromHmsOpt(3, 0, 0));
    expect(parseWindow(" 23:59 ")).toEqual(NaiveTime.fromHmsOpt(23, 59, 0));
    for (const bad of ["3:00", "24:00", "12:60", "noon", "", "12:5", "-1:00"]) {
      expect(parseWindow(bad), bad).toBeUndefined();
    }
  });

  test("a change keeps what it leaves out and refuses what is out of range", () => {
    const before = UpdateSettings.default();
    expect([before.check, before.check_every_hours, before.auto_install, before.window]).toEqual([
      true,
      6,
      false,
      "03:00",
    ]);
    expect(SettingsChange.applyTo(SettingsChange.default(), before)).toEqual(before);
    const change = { ...SettingsChange.default(), check_every_hours: 12, auto_install: true, window: "04:30" };
    const after = SettingsChange.applyTo(change, before);
    expect([after.check, after.check_every_hours, after.auto_install, after.window]).toEqual([
      true,
      12,
      true,
      "04:30",
    ]);
    const off = { ...SettingsChange.default(), check: false };
    expect(SettingsChange.applyTo(off, after).check).toBe(false);
    for (const hours of [0, 25]) {
      const bad = { ...SettingsChange.default(), check_every_hours: hours };
      expect(invalidField(() => SettingsChange.applyTo(bad, before), "check_every_hours")).toBe(true);
    }
    const bad = { ...SettingsChange.default(), window: "25:00" };
    expect(invalidField(() => SettingsChange.applyTo(bad, before), "window")).toBe(true);
    expect(() => SettingsChange.fromJson(JSON.parse('{"every":3}'))).toThrow();
  });

  test("requesters and notices name who and where", () => {
    const id = newId();
    const user = Actor.user({ id, email: "a@example.com", roles: ["admin"] });
    const who = requester(user);
    expect([who.kind, who.person]).toEqual(["user", id]);
    expect(requester(Actor.localRoot()).kind).toBe("local_root");
    expect(system().kind).toBe("system");
    const note = notice("New", "Body", "0.2.5");
    expect(note.url).toBe("/settings/server#updates");
    expect((note.data as { version: string }).version).toBe("0.2.5");
  });

  // Beyond the Rust tests: what `serde_json::from_value::<UpdateSettings>` refuses. `check_every_hours` is a `u8`, so
  // a stored float is refused as serde refused it, never read as the integer it equals.
  test("stored settings are refused as serde refused them", () => {
    const failure = (value: unknown): string => {
      try {
        UpdateSettings.fromJson(value);
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        return "refused";
      }
      return "read";
    };
    expect(failure({ check_every_hours: f64(6) })).toBe("refused");
    expect(failure({ check_every_hours: f64(1) })).toBe("refused");
    expect(failure({ check_every_hours: f64(7446) })).toBe("refused");
    expect(failure({ check_every_hours: 256 })).toBe("refused");
    expect(failure({ check_every_hours: -1 })).toBe("refused");
    expect(failure({ check_every_hours: "6" })).toBe("refused");
    expect(failure({ check_every_hours: null })).toBe("refused");
    expect(failure({ check: f64(1) })).toBe("refused");
    expect(failure({ window: 3 })).toBe("refused");
    expect(failure(null)).toBe("refused");
    expect(failure(f64(50))).toBe("refused");
    expect(failure([true, 6, false, "03:00", 1])).toBe("refused");
    expect(UpdateSettings.fromJson([false, 2])).toEqual({ ...UpdateSettings.default(), check: false, check_every_hours: 2 });
    expect(UpdateSettings.fromJson({ check_every_hours: 24, other: f64(1) })).toEqual({
      ...UpdateSettings.default(),
      check_every_hours: 24,
    });

    // `serde_json::from_value::<Checked>`: `at` is chrono's `DateTime<Utc>` (UTC, nanoseconds and `:60` kept).
    const checkFailure = (value: unknown): string => {
      try {
        Checked.fromJson(value);
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        return "refused";
      }
      return "read";
    };
    expect(checkFailure({ at: f64(1) })).toBe("refused");
    expect(checkFailure({ at: "x" })).toBe("refused");
    expect(checkFailure({ notified: f64(1) })).toBe("refused");
    expect(checkFailure({ auto_tried: ["0.2.6"] })).toBe("refused");
    expect(checkFailure({ release: { version: "1", notes: "n" } })).toBe("refused");
    expect(Checked.fromJson({ at: "2026-12-19T10:00:00.5+02:00" }).at).toBe("2026-12-19T08:00:00.500Z");
    expect(Checked.fromJson({ at: "2016-12-31T23:59:60.123456789Z" }).at).toBe("2016-12-31T23:59:60.123456789Z");
    expect(Checked.fromJson([null, null, null, "0.2.6"])).toEqual({ ...Checked.default(), notified: "0.2.6" });
  });

  // Beyond the Rust tests: what the database holds reads as serde read it, numbers written as `6.0` included.
  test("stored settings and checks read as serde reads them", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const state = testState([]);
    try {
      await state.attachDb(await temp.connect());
      const sql = state.db().sql;
      const store = (key: string, text: string) =>
        sql.unsafe("INSERT INTO omz.settings (key, value) VALUES ($1, $2::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [
          key,
          text,
        ]);
      expect(await loadSettings(state)).toEqual(UpdateSettings.default());
      await store("server.update.settings", '{"check_every_hours": 12, "other": 1.0}');
      expect(JSON.stringify(await loadSettings(state))).toBe(
        '{"check":true,"check_every_hours":12,"auto_install":false,"window":"03:00"}',
      );
      // serde reads no `u8` from a float: a stored 6.0 fails as it did in Rust.
      await store("server.update.settings", '{"check_every_hours": 6.0}');
      const refused = await loadSettings(state).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(OmzError);
      expect([(refused as OmzError).status(), (refused as OmzError).body().error.code]).toEqual([500, "internal_error"]);
      expect((refused as OmzError).kind).toBe("json");
      expect((refused as OmzError).cause).toBeInstanceOf(Error);
      await store("server.update.settings", '{"auto_install": 1.0}');
      await expect(loadSettings(state)).rejects.toBeInstanceOf(OmzError);
      await saveSettings(state, { ...UpdateSettings.default(), check_every_hours: 2 });
      expect((await loadSettings(state)).check_every_hours).toBe(2);

      expect(await loadChecked(state)).toEqual(Checked.default());
      const at = "2026-12-19T10:00:00.123456789Z";
      await store(
        "server.update.checked",
        JSON.stringify({
          at,
          release: {
            version: "0.2.6",
            notes: "Fixes",
            notes_url: null,
            published_at: "2026-12-18T00:00:00Z",
            assets: { b: "https://example.com/b", a: "https://example.com/a" },
            base: null,
            manifest: { version: "0.2.6", manual: false },
          },
          error: null,
          notified: "0.2.6",
          auto_tried: ["0.2.6", "2026-12-19"],
          source: "GitHub Releases",
        }),
      );
      const checked = await loadChecked(state);
      expect(checked.at).toBe(at);
      expect(JSON.stringify(checked.release)).toBe(
        '{"version":"0.2.6","notes":"Fixes","notes_url":null,"published_at":"2026-12-18T00:00:00Z",' +
          '"assets":{"a":"https://example.com/a","b":"https://example.com/b"},"base":null,' +
          '"manifest":{"version":"0.2.6","min_from":null,"manual":false,"notes_url":null}}',
      );
      expect(checked.auto_tried).toEqual(["0.2.6", "2026-12-19"]);
      await saveChecked(state, checked);
      expect(await loadChecked(state)).toEqual(checked);
      // A number where serde wants a string fails, a float as much as an integer.
      await store("server.update.checked", '{"notified": 1.0}');
      await expect(loadChecked(state)).rejects.toBeInstanceOf(OmzError);

      const id = newId();
      await audit(state, { kind: "user", person: id }, "server.update.check", { latest: null, error: "x" });
      await audit(state, { kind: "system", person: "not a uuid" }, "server.update.done", {});
      const rows = await sql.unsafe("SELECT actor_kind, actor_id, action, target, data FROM omz.audit_log ORDER BY id");
      expect(rows.map((row) => [row["actor_kind"], row["actor_id"], row["action"], row["target"]])).toEqual([
        ["user", id, "server.update.check", "server"],
        ["system", null, "server.update.done", "server"],
      ]);
      expect(rows[0]?.["data"]).toEqual({ error: "x", latest: null });
    } finally {
      await state.dbIfAttached()?.close(0);
      await temp.drop();
    }
  });
});
