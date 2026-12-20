import { afterAll, beforeAll, expect, test } from "bun:test";

import { type Db, MIGRATOR as CORE, OmzError, runMigrations, type Sql } from "../../core/index.ts";
import { TempDb } from "../../core/testing.ts";
import { decrypt, encrypt } from "./crypto.ts";
import { MIGRATOR } from "./migrations/index.ts";
import { settingsDefault } from "./model.ts";
import type { Alert } from "./model.ts";
import {
  cleanName,
  deleteHost,
  dropAlert,
  host,
  hosts,
  insertCode,
  liveCode,
  openAlerts,
  saveAlert,
  saveHost,
  setSettings,
  settings,
  touch,
  useCode,
} from "./store.ts";
import type { NewHost } from "./store.ts";

test("names keep what the table allows", () => {
  expect(cleanName("lab-cluster")).toBe("lab-cluster");
  expect(cleanName("-pve 1/x")).toBe("pve1x");
  expect(cleanName("...")).toBe("pve");
  expect(cleanName("n".repeat(80))).toHaveLength(56);
});

// Database round trip against native PostgreSQL; skipped when OMZ_TEST_DATABASE_URL is unset.

let temp: TempDb | null = null;
let db: Db | null = null;
let sql: Sql | null = null;

beforeAll(async () => {
  temp = await TempDb.create();
  if (temp === null) return;
  db = await temp.connect();
  sql = db.sql;
  await runMigrations(sql, [CORE, MIGRATOR]);
});

afterAll(async () => {
  await db?.close();
  await temp?.drop();
});

const newHost = (over: Partial<NewHost> = {}): NewHost => ({
  name: "lab",
  url: "https://10.0.0.5:8006/",
  cluster: "lab",
  token_id: "omz@pve!omz",
  token_secret: new Uint8Array([1, 2, 3]),
  fingerprint: "ab".repeat(32),
  endpoints: [{ node: "pve-2", url: "https://10.0.0.6:8006/", fingerprint: null }],
  nodes: ["pve-1", "pve-2"],
  added_by: null,
  ...over,
});

test("hosts save, re-enroll in place, take free names and go with their alerts", async () => {
  if (!sql) return;
  const first = await saveHost(sql, newHost());
  expect(first.name).toBe("lab");
  expect(first.endpoints).toEqual([{ node: "pve-2", url: "https://10.0.0.6:8006/", fingerprint: null }]);
  expect(Array.from(first.token_secret)).toEqual([1, 2, 3]);
  // `Json<Vec<Endpoint>>`: a missing `fingerprint` (an `Option`) reads as `None`, a missing `url` is a decode error.
  await sql.unsafe(`UPDATE omz.proxmox_hosts SET endpoints = '[{"node":"pve-2","url":"https://10.0.0.6:8006/"}]' WHERE id = $1`, [first.id]);
  expect((await host(sql, first.id))?.endpoints).toEqual([{ node: "pve-2", url: "https://10.0.0.6:8006/", fingerprint: null }]);
  await sql.unsafe(`UPDATE omz.proxmox_hosts SET endpoints = '[{"node":"pve-2","fingerprint":null}]' WHERE id = $1`, [first.id]);
  const undecodable = await host(sql, first.id).then(
    () => null,
    (error: unknown) => error,
  );
  expect((undecodable as OmzError).body().error.code).toBe("database_error");
  await sql.unsafe(`UPDATE omz.proxmox_hosts SET endpoints = '[{"node":"pve-2","url":"https://10.0.0.6:8006/","fingerprint":null}]' WHERE id = $1`, [first.id]);
  expect(first.added_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3}|\.\d{6}|\.\d{9})?Z$/);
  const again = await saveHost(sql, newHost({ url: "https://10.0.0.7:8006/", nodes: ["pve-1"] }));
  expect(again.id).toBe(first.id);
  expect(again.url).toBe("https://10.0.0.7:8006/");
  expect(again.nodes).toEqual(["pve-1"]);
  const other = await saveHost(sql, newHost({ cluster: "other", url: "https://10.0.1.5:8006/" }));
  expect(other.name).toBe("lab-2");
  const standalone = await saveHost(sql, newHost({ name: "-pve 9", cluster: null, endpoints: [], nodes: [] }));
  expect(standalone.name).toBe("pve9");
  expect((await hosts(sql)).map((h) => h.name)).toEqual(["lab", "lab-2", "pve9"]);

  await touch(sql, first.id, "2026-12-16T18:02:23.123Z", "boom", []);
  const touched = await host(sql, first.id);
  expect(touched?.last_seen).toBe("2026-12-16T18:02:23.123Z");
  expect(touched?.last_error).toBe("boom");
  expect(touched?.nodes).toEqual(["pve-1"]);
  // A nanosecond `DateTime<Utc>` binds as sqlx bound it: whole microseconds, truncated (PostgreSQL would round).
  await touch(sql, first.id, "2026-12-16T18:02:23.1234569Z", null, []);
  expect((await host(sql, first.id))?.last_seen).toBe("2026-12-16T18:02:23.123456Z");
  await touch(sql, first.id, "2026-12-16T18:02:23.123Z", "boom", []);
  await touch(sql, first.id, null, null, ["pve-1", "pve-3"]);
  const kept = await host(sql, first.id);
  expect(kept?.last_seen).toBe("2026-12-16T18:02:23.123Z");
  expect(kept?.nodes).toEqual(["pve-1", "pve-3"]);

  const alert: Alert = {
    id: "node_offline:node:lab/pve-1",
    severity: "critical",
    kind: "node_offline",
    target: "node:lab/pve-1",
    message: "pve-1 is offline",
    since: "2026-12-16T18:02:23.5Z",
  };
  await saveAlert(sql, first.id, alert);
  await saveAlert(sql, first.id, { ...alert, message: "still offline" });
  await saveAlert(sql, other.id, { ...alert, id: "cpu_high:node:lab-2/a", kind: "cpu_high", severity: "warning", since: "2026-12-16T18:00:00Z" });
  const open = await openAlerts(sql);
  expect(open.map(([h, a]) => [h, a.id, a.message, a.since])).toEqual([
    [other.id, "cpu_high:node:lab-2/a", "pve-1 is offline", "2026-12-16T18:00:00Z"],
    [first.id, alert.id, "still offline", "2026-12-16T18:02:23.500Z"],
  ]);
  await saveAlert(sql, other.id, { ...alert, id: "mem_high:node:lab-2/a", kind: "mem_high", since: "2026-12-16T18:00:00.999999999Z" });
  expect((await openAlerts(sql)).find(([, a]) => a.id === "mem_high:node:lab-2/a")?.[1].since).toBe("2026-12-16T18:00:00.999999Z");
  await dropAlert(sql, "mem_high:node:lab-2/a");
  await dropAlert(sql, "cpu_high:node:lab-2/a");
  expect(await deleteHost(sql, first.id)).toBe(true);
  expect(await deleteHost(sql, first.id)).toBe(false);
  expect(await host(sql, first.id)).toBeNull();
  expect(await openAlerts(sql)).toEqual([]);
});

test("codes work once and only while fresh", async () => {
  if (!sql) return;
  const hash = new Uint8Array([9, 9, 9]);
  const by = "01900000-0000-7000-8000-000000000001";
  await insertCode(sql, hash, by, "2099-01-01T00:00:00Z");
  expect(await liveCode(sql, hash)).toEqual({ createdBy: by });
  const hostId = "01900000-0000-7000-8000-000000000002";
  expect(await useCode(sql, hash, hostId)).toBe(true);
  expect(await useCode(sql, hash, hostId)).toBe(false);
  expect(await liveCode(sql, hash)).toBeNull();
  const old = new Uint8Array([7]);
  await insertCode(sql, old, null, "2000-01-01T00:00:00Z");
  expect(await liveCode(sql, old)).toBeNull();
});

test("settings default, save and read back; secrets seal under one stored key", async () => {
  if (!sql) return;
  expect(await settings(sql)).toEqual(settingsDefault());
  const changed = { ...settingsDefault(), poll_s: 10, notify: false };
  await setSettings(sql, changed);
  expect(await settings(sql)).toEqual(changed);
  const sealed = await encrypt(sql, new TextEncoder().encode("s3cret"));
  expect(new TextDecoder().decode(await decrypt(sql, sealed))).toBe("s3cret");
  const [stored] = await sql.unsafe("SELECT jsonb_typeof(value) AS t, value #>> '{}' AS v FROM omz.settings WHERE key = 'proxmox.secret_key'");
  expect(stored?.t).toBe("string");
  expect(String(stored?.v)).toMatch(/^[A-Za-z0-9_-]{43}$/);
});

test("settings stored with whole-number floats and big integers read back as numbers", async () => {
  if (!sql) return;
  // Thresholds of 1.0 are stored as serde writes an `f64` (`1.0`), and core's reader gives them back as `F64`s.
  const whole = { ...settingsDefault(), thresholds: { cpu: 1, mem: 50, storage: 0, sustain_s: 60 } };
  await setSettings(sql, whole);
  const [text] = await sql.unsafe("SELECT value::text AS v FROM omz.settings WHERE key = 'proxmox.settings'");
  expect(String(text?.v)).toContain('"cpu": 1.0');
  const read = await settings(sql);
  expect(read).toEqual(whole);
  expect(read.thresholds.cpu > 0.5 && typeof read.thresholds.mem === "number").toBe(true);
  // serde reads a `u64` into an `f64` field too.
  await sql.unsafe(
    "UPDATE omz.settings SET value = '{\"poll_s\": 5, \"notify\": true, \"thresholds\": " +
      "{\"cpu\": 1.0, \"mem\": 18446744073709551615, \"storage\": 0.5, \"sustain_s\": 60}}' " +
      "WHERE key = 'proxmox.settings'",
  );
  expect((await settings(sql)).thresholds).toEqual({ cpu: 1, mem: 2 ** 64, storage: 0.5, sustain_s: 60 });
  // A `u32` takes no float: `5.0` is refused.
  await sql.unsafe(
    "UPDATE omz.settings SET value = jsonb_set(value, '{poll_s}', '5.0') WHERE key = 'proxmox.settings'",
  );
  const refused = await settings(sql).then(
    () => null,
    (error: unknown) => error,
  );
  expect(refused).toBeInstanceOf(OmzError);
  expect((refused as OmzError).body().error.code).toBe("internal_error");
  // `deny_unknown_fields`, null against missing: `notify` is a plain `bool`.
  await sql.unsafe(
    "UPDATE omz.settings SET value = '{\"poll_s\": 5, \"notify\": null, \"thresholds\": " +
      "{\"cpu\": 1.0, \"mem\": 1, \"storage\": 0.5, \"sustain_s\": 60}}' WHERE key = 'proxmox.settings'",
  );
  await expect(settings(sql)).rejects.toBeInstanceOf(OmzError);
});
