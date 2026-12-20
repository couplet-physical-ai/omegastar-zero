//! Plugins: registering, versions from bundles and URLs, serving bundle files, audiences and layout inputs.
//! The Rust tests built bundles with the `tar`, `flate2` and `zip` crates.
//! Here `tgz` writes the same GNU tar headers, and `zip` writes the same deflated entries by hand.

import { describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateRawSync, gunzipSync, gzipSync } from "node:zlib";

import { Actor } from "../../../core/index.ts";
import { type Audience, defaultAudience } from "../audience.ts";
import { registerHosted, removeHosted, setHostedState, type HostedPlugin } from "../index.ts";
import { cacheControl, REVALIDATE } from "../plugins/cache.ts";
import { type Manifest, ManifestSchema } from "../plugins/model.ts";
import { ada, adaKey, type App, app as platformApp, pair, TempDb, user, type Value } from "./harness.ts";

const OK = 200;
const CREATED = 201;
const NO_CONTENT = 204;
const BAD_REQUEST = 400;
const UNAUTHORIZED = 401;
const FORBIDDEN = 403;
const NOT_FOUND = 404;
const CONFLICT = 409;

const PLUGINS = "/api/v1/platform/plugins";
const BOARD = "/api/v1/platform/plugins/acme.board";
const VERSIONS = "/api/v1/platform/plugins/acme.board/versions";

const ENCODER = new TextEncoder();

function bytesOf(text: string): Uint8Array {
  return ENCODER.encode(text);
}

function manifest(): Value {
  return {
    version: "1.0.0",
    remote: { name: "acme_board" },
    exposes: { "./Board": { kind: "page" } },
    contributes: {
      spaces: [{ id: "acme", name: "Acme", home: "main" }],
      pages: [{ id: "main", title: "Board", component: "./Board" }],
      nav: [{ space: "acme", page: "main", label: "Board" }],
    },
  };
}

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

/// A GNU tar header (`tar::Header::new_gnu` with a size, mode 0644 and a path), as `tar::Builder::append_data` writes it.
function tarHeader(path: string, size: number): Uint8Array {
  const header = new Uint8Array(512);
  const put = (offset: number, text: string) => header.set(bytesOf(text), offset);
  put(0, path);
  put(100, octal(0o644, 8));
  put(108, octal(0, 8));
  put(116, octal(0, 8));
  put(124, octal(size, 12));
  put(136, octal(0, 12));
  put(156, "0");
  put(257, "ustar ");
  put(263, " \0");
  header.fill(0x20, 148, 156);
  const sum = header.reduce((total, b) => total + b, 0);
  put(148, `${sum.toString(8).padStart(6, "0")}\0 `);
  return header;
}

function tgz(files: [string, Uint8Array][]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const [path, bytes] of files) {
    parts.push(tarHeader(path, bytes.length), bytes, new Uint8Array((512 - (bytes.length % 512)) % 512));
  }
  parts.push(new Uint8Array(1024));
  return new Uint8Array(gzipSync(Buffer.concat(parts)));
}

/// A `.zip` with deflated entries (`zip::write::SimpleFileOptions::default()`).
function zip(files: [string, Uint8Array][]): Uint8Array {
  const locals: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [path, bytes] of files) {
    const name = bytesOf(path);
    const data = new Uint8Array(deflateRawSync(bytes));
    const crc = crc32(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(0x0314, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt16LE(0, 12);
    entry.writeUInt16LE(0x21, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(bytes.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    central.push(entry, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

/// A `multipart/form-data` body holding `bytes` in the field `field`.
function form(field: string, bytes: Uint8Array): [string, Uint8Array] {
  const head = bytesOf(
    `--b0undary\r\nContent-Disposition: form-data; name="${field}"; filename="bundle.zip"\r\n` +
      "Content-Type: application/zip\r\n\r\n",
  );
  const body = Buffer.concat([head, bytes, bytesOf("\r\n--b0undary--\r\n")]);
  return ["multipart/form-data; boundary=b0undary", new Uint8Array(body)];
}

async function upload(app: App, who: Actor, body: [string, Uint8Array]): Promise<[number, Value]> {
  const [status, , bytes] = await app.raw(who, "POST", VERSIONS, body);
  return [status, JSON.parse(new TextDecoder().decode(bytes))];
}

async function fileStatus(app: App, who: Actor, path: string): Promise<number> {
  return (await app.raw(who, "GET", `/plugins/acme.board/${path}`, null))[0];
}

function firstBundle(): Uint8Array {
  return tgz([
    ["dist/omegastar-plugin.json", bytesOf(JSON.stringify(manifest()))],
    ["dist/remoteEntry.js", bytesOf("export const x = 1;")],
  ]);
}

/// A bundle at `version` whose remote entry imports `assets/<chunk>`, with one chunk path every version has.
function versionOf(version: string, chunk: string): Uint8Array {
  return tgz([
    ["omegastar-plugin.json", bytesOf(JSON.stringify({ ...manifest(), version }))],
    ["remoteEntry.js", bytesOf(`import("./assets/${chunk}"); // ${version}`)],
    [`assets/${chunk}`, bytesOf(`export const v = "${version}";`)],
    ["assets/shared-Sh4r3d00.js", bytesOf(`export const shared = "${version}";`)],
  ]);
}

/// The built tasks-board example: `OMZ_TEST_PLUGIN_BUNDLE`, else what `bun run bundle` leaves in its folder.
function tasksBoard(): Uint8Array | null {
  const path =
    process.env["OMZ_TEST_PLUGIN_BUNDLE"] ??
    join(import.meta.dir, "../../../../../examples/tasks-board/tasks-board.tar.gz");
  return existsSync(path) ? new Uint8Array(readFileSync(path)) : null;
}

/// The warnings of an upload answer about a federation name another plugin has.
const clashes = (answer: Value): string[] =>
  (answer.warnings as string[]).filter((w) => w.includes("federation name"));

/// A bundle of the manifest alone at `version`, with `remote.name` set or left out.
function manifestOnly(name: string | null, version = "1.0.0"): [string, Uint8Array] {
  const own = { ...manifest(), version, remote: name === null ? {} : { name } };
  return ["application/gzip", tgz([["omegastar-plugin.json", bytesOf(JSON.stringify(own))]])];
}

async function registered(app: App, admin: Actor): Promise<void> {
  const made = await app.ok(admin, "PUT", BOARD, { name: "Board" });
  expect([made.enabled, made.current_version, made.versions]).toEqual([false, null, []]);
}

/// Runs `body` against a fresh database and the platform router; skips when `OMZ_TEST_DATABASE_URL` is unset.
async function withApp(body: (app: App) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) return;
  const platform = await platformApp(temp.url);
  try {
    await body(platform);
  } finally {
    await platform.close();
    await temp.drop();
  }
}

/// `acme.board` at version 1.0.0, enabled for the `builder` role; its ingest answer.
async function published(app: App, admin: Actor): Promise<Value> {
  await registered(app, admin);
  const [status, ingest] = await upload(app, admin, ["application/gzip", firstBundle()]);
  expect(status).toBe(CREATED);
  await app.ok(admin, "PATCH", BOARD, { enabled: true, audience: { roles: ["builder"] } });
  return ingest;
}

describe("plugins", () => {
  test("bundles_are_versioned", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await registered(app, admin);
      const refused = await app.refusal(admin, "PATCH", BOARD, { enabled: true });
      expect(refused).toEqual(pair(CONFLICT, "no_version"));
      const [status, first] = await upload(app, admin, ["application/gzip", firstBundle()]);
      expect([status, first.version, first.warnings]).toEqual([CREATED, "1.0.0", []]);
      const [againStatus, again] = await upload(app, admin, ["application/gzip", firstBundle()]);
      expect([againStatus, again.error.code]).toEqual([CONFLICT, "version_exists"]);
      const bare = zip([["main.js", bytesOf("1")]]);
      const [secondStatus, second] = await upload(app, admin, form("bundle", bare));
      expect([secondStatus, second.version]).toEqual([CREATED, "r2"]);
      const warnings: string[] = second.warnings;
      expect(warnings[0]?.includes("no remoteEntry.js") && warnings[1]?.startsWith("no exposes")).toBe(true);
      const shown = await app.get(admin, BOARD);
      const versions = (shown.versions as Value[]).map((v) => v.version);
      expect([versions, shown.current_version]).toEqual([["r2", "1.0.0"], "r2"]);
      expect([shown.versions[0].source, shown.contributes]).toEqual([{ kind: "upload" }, {}]);
      const patch = { enabled: true, current_version: "1.0.0", audience: { roles: ["builder"] } };
      const patched = await app.ok(admin, "PATCH", BOARD, patch);
      expect([patched.enabled, patched.contributes.pages[0].id]).toEqual([true, "main"]);
      const unknown = { current_version: "9" };
      expect(await app.refusal(admin, "PATCH", BOARD, unknown)).toEqual(pair(BAD_REQUEST, "invalid_input"));
      expect((await app.get(admin, BOARD)).current_version).toBe("1.0.0");
      const actions = await app.actions("platform/plugins/%");
      const want = [
        "platform.plugin.put",
        "platform.plugin.version_add",
        "platform.plugin.version_add",
        "platform.plugin.update",
      ];
      expect(actions).toEqual(want);
    });
  });

  test("only_a_version_that_is_not_current_is_deleted", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await registered(app, admin);
      expect((await upload(app, admin, ["application/gzip", firstBundle()]))[0]).toBe(CREATED);
      expect((await upload(app, admin, form("bundle", zip([["main.js", bytesOf("1")]]))))[0]).toBe(CREATED);
      await app.ok(admin, "PATCH", BOARD, { current_version: "1.0.0" });
      const current = await app.refusal(admin, "DELETE", `${VERSIONS}/1.0.0`, null);
      expect(current).toEqual(pair(CONFLICT, "version_current"));
      const member = user(["member"]);
      expect((await app.raw(member, "DELETE", `${VERSIONS}/r2`, null))[0]).toBe(FORBIDDEN);
      expect((await app.raw(admin, "DELETE", `${VERSIONS}/r2`, null))[0]).toBe(NO_CONTENT);
      expect((await app.raw(admin, "DELETE", `${VERSIONS}/r2`, null))[0]).toBe(NOT_FOUND);
      const left = await app.get(admin, BOARD);
      expect([left.versions[0].version, (left.versions as Value[]).length]).toEqual(["1.0.0", 1]);
      const [files] = await app.state
        .db()
        .pool()
        .unsafe(
          "SELECT count(*) FROM omz.platform_plugin_files WHERE plugin_id = 'acme.board' AND version = 'r2'",
        );
      expect(Number(files?.["count"])).toBe(0);
      const actions = await app.actions("platform/plugins/%");
      expect(actions.at(-1)).toBe("platform.plugin.version_delete");
    });
  });

  test("a_plugin_reaches_only_people_with_the_permissions_it_requires", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await registered(app, admin);
      const needs = manifest();
      needs.requires = ["x.tasks:read", "x.tasks:write"];
      const bundle = tgz([
        ["omegastar-plugin.json", bytesOf(JSON.stringify(needs))],
        ["remoteEntry.js", bytesOf("export const x = 1;")],
      ]);
      expect((await upload(app, admin, ["application/gzip", bundle]))[0]).toBe(CREATED);
      await app.ok(admin, "PATCH", BOARD, { enabled: true, audience: { everyone: true } });
      const pluginsFor = async (roles: string[]) =>
        ((await app.get(user(roles), "/api/v1/platform/layout")).plugins as Value[]).length;
      expect(await pluginsFor(["member"])).toBe(0);
      expect(await pluginsFor(["member", "x.tasks:read"])).toBe(0);
      expect(await pluginsFor(["member", "x.tasks:read", "x.tasks:write"])).toBe(1);
      expect(await pluginsFor(["admin"])).toBe(1);
    });
  });

  test("bundle_files_are_served_to_the_plugins_audience", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await published(app, admin);
      const builder = user(["builder"]);
      const [status, headers, body] = await app.raw(builder, "GET", "/plugins/acme.board/remoteEntry.js", null);
      expect([status, new TextDecoder().decode(body)]).toEqual([OK, "export const x = 1;"]);
      expect(headers.get("content-type")).toBe("text/javascript; charset=utf-8");
      const member = user(["member"]);
      expect(await fileStatus(app, member, "remoteEntry.js")).toBe(NOT_FOUND);
      expect(await fileStatus(app, admin, "main.js")).toBe(NOT_FOUND);
      expect(await fileStatus(app, admin, "omegastar-plugin.json")).toBe(OK);
      const bare = zip([["main.js", bytesOf("1")]]);
      await upload(app, admin, form("file", bare));
      expect(await fileStatus(app, builder, "main.js")).toBe(OK);
      // The new version has no remoteEntry.js, so the older one's is served (0.3.0; v0.2.5 answered 404).
      expect(await fileStatus(app, builder, "remoteEntry.js")).toBe(OK);
      await app.ok(admin, "PATCH", BOARD, { enabled: false });
      expect(await fileStatus(app, builder, "main.js")).toBe(NOT_FOUND);
      expect(await fileStatus(app, admin, "main.js")).toBe(OK);
      expect(await app.status(admin, "DELETE", BOARD, null)).toBe(NO_CONTENT);
      expect(await fileStatus(app, admin, "main.js")).toBe(NOT_FOUND);
      expect(await app.status(admin, "DELETE", BOARD, null)).toBe(NOT_FOUND);
      expect((await app.actions("platform/plugins/%")).at(-1)).toBe("platform.plugin.delete");
    });
  });

  test("an_open_session_gets_the_chunks_of_the_version_it_loaded", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await registered(app, admin);
      const add = async (version: string, chunk: string): Promise<void> => {
        expect((await upload(app, admin, ["application/gzip", versionOf(version, chunk)]))[0]).toBe(CREATED);
      };
      await add("1.0.0", "Board-Aaaa1111.js");
      await app.ok(admin, "PATCH", BOARD, { enabled: true, audience: { roles: ["builder"] } });
      const builder = user(["builder"]);
      const text = async (who: Actor, path: string): Promise<[number, string]> => {
        const [status, , body] = await app.raw(who, "GET", `/plugins/acme.board/${path}`, null);
        return [status, new TextDecoder().decode(body)];
      };
      // An update: the new entry and its chunk; the old chunk stays where the old entry finds it.
      await add("2.0.0", "Board-Bbbb2222.js");
      expect(await text(builder, "remoteEntry.js")).toEqual([OK, 'import("./assets/Board-Bbbb2222.js"); // 2.0.0']);
      expect(await text(builder, "assets/Board-Aaaa1111.js")).toEqual([OK, 'export const v = "1.0.0";']);
      expect(await text(builder, "assets/Board-Bbbb2222.js")).toEqual([OK, 'export const v = "2.0.0";']);
      // A path every version has comes from the current one.
      expect(await text(builder, "assets/shared-Sh4r3d00.js")).toEqual([OK, 'export const shared = "2.0.0";']);
      // A rollback: the newest other version that has a path serves it.
      await add("3.0.0", "Board-Cccc3333.js");
      await app.ok(admin, "PATCH", BOARD, { current_version: "1.0.0" });
      expect(await text(builder, "remoteEntry.js")).toEqual([OK, 'import("./assets/Board-Aaaa1111.js"); // 1.0.0']);
      expect(await text(builder, "assets/shared-Sh4r3d00.js")).toEqual([OK, 'export const shared = "1.0.0";']);
      expect(await text(builder, "assets/Board-Cccc3333.js")).toEqual([OK, 'export const v = "3.0.0";']);
      expect(await text(builder, "assets/Board-Bbbb2222.js")).toEqual([OK, 'export const v = "2.0.0";']);
      // The plugin's audience still applies, and a deleted version's own files go with it.
      expect(await fileStatus(app, user(["member"]), "assets/Board-Bbbb2222.js")).toBe(NOT_FOUND);
      expect(await app.status(admin, "DELETE", `${VERSIONS}/2.0.0`, null)).toBe(NO_CONTENT);
      expect(await fileStatus(app, builder, "assets/Board-Bbbb2222.js")).toBe(NOT_FOUND);
      expect(await fileStatus(app, builder, "assets/Board-Cccc3333.js")).toBe(OK);
      await app.ok(admin, "PATCH", BOARD, { enabled: false });
      expect(await fileStatus(app, builder, "assets/Board-Cccc3333.js")).toBe(NOT_FOUND);
    });
  });

  test("plugin_files_carry_a_tag_a_cache_policy_and_gzip", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await registered(app, admin);
      const entry = 'import("./assets/Board-Aaaa1111.js");\n'.repeat(40);
      const bundle = tgz([
        ["omegastar-plugin.json", bytesOf(JSON.stringify(manifest()))],
        ["remoteEntry.js", bytesOf(entry)],
        ["assets/Board-Aaaa1111.js", bytesOf("export default 1;")],
        ["assets/logo.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47])],
      ]);
      expect((await upload(app, admin, ["application/gzip", bundle]))[0]).toBe(CREATED);
      await app.ok(admin, "PATCH", BOARD, { enabled: true, audience: { roles: ["builder"] } });
      const builder = user(["builder"]);
      const get = (path: string, headers: Record<string, string> = {}, who: Actor = builder) =>
        app.fetch(who, "GET", `/plugins/acme.board/${path}`, headers);
      // The remote entry is revalidated on every load, and a named tag answers 304 with no body.
      const plain = await get("remoteEntry.js");
      const tag = plain.headers.get("etag") ?? "";
      const control = plain.headers.get("cache-control");
      expect([plain.status, control, plain.headers.get("content-encoding"), await plain.text()]).toEqual([
        OK,
        "no-cache",
        null,
        entry,
      ]);
      expect([tag, plain.headers.get("vary")]).toEqual([expect.stringMatching(/^"[0-9a-f]{32}"$/), "accept-encoding"]);
      const again = await get("remoteEntry.js", { "if-none-match": tag });
      expect([again.status, again.headers.get("etag"), (await again.arrayBuffer()).byteLength]).toEqual([304, tag, 0]);
      // gzip when the request accepts it, under its own tag.
      const zipped = await get("remoteEntry.js", { "accept-encoding": "gzip, deflate, br" });
      const gzipTag = zipped.headers.get("etag") ?? "";
      const packed = new Uint8Array(await zipped.arrayBuffer());
      const type = zipped.headers.get("content-type");
      expect([zipped.status, zipped.headers.get("content-encoding"), gzipTag, type]).toEqual([
        OK,
        "gzip",
        `${tag.slice(0, -1)}-gzip"`,
        "text/javascript; charset=utf-8",
      ]);
      expect([new TextDecoder().decode(gunzipSync(packed)), packed.byteLength < entry.length]).toEqual([entry, true]);
      expect((await get("remoteEntry.js", { "accept-encoding": "gzip", "if-none-match": gzipTag })).status).toBe(304);
      // A content-hashed chunk is kept for a year; an image is never gzip.
      const chunk = await get("assets/Board-Aaaa1111.js");
      expect([chunk.status, chunk.headers.get("cache-control")]).toEqual([OK, "private, max-age=31536000, immutable"]);
      const png = await get("assets/logo.png", { "accept-encoding": "gzip" });
      const pngHeaders = ["content-encoding", "vary", "cache-control"].map((name) => png.headers.get(name));
      expect([png.status, ...pngHeaders]).toEqual([OK, null, null, "no-cache"]);
      // The audience applies before any tag is read.
      expect((await get("remoteEntry.js", { "if-none-match": tag }, user(["member"]))).status).toBe(NOT_FOUND);
      // A new version's entry has another tag, so the old tag gets the new bytes.
      const next = tgz([["remoteEntry.js", bytesOf("export const v = 2;")]]);
      expect((await upload(app, admin, ["application/gzip", next]))[0]).toBe(CREATED);
      const updated = await get("remoteEntry.js", { "if-none-match": tag });
      expect([updated.status, await updated.text()]).toEqual([OK, "export const v = 2;"]);
    });
  });

  test("the_tasks_board_bundle_loads_again_with_one_request_and_no_bytes", async () => {
    const bundle = tasksBoard();
    if (bundle === null) {
      process.stderr.write("skipped: no built tasks-board bundle (examples/tasks-board: bun run bundle)\n");
      return;
    }
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await registered(app, admin);
      expect((await upload(app, admin, ["application/gzip", bundle]))[0]).toBe(CREATED);
      await app.ok(admin, "PATCH", BOARD, { enabled: true, audience: { everyone: true } });
      const rows = await app.state
        .db()
        .pool()
        .unsafe("SELECT path FROM omz.platform_plugin_files WHERE plugin_id = 'acme.board' ORDER BY path");
      // A page load fetches the remote entry and every chunk: all the bundle's scripts.
      const scripts = rows.map((r) => String(r["path"])).filter((path) => path.endsWith(".js"));
      const member = user(["member", "x.tasks:read", "x.tasks:write"]);
      const get = (path: string, headers: Record<string, string>) =>
        app.fetch(member, "GET", `/plugins/acme.board/${path}`, headers);
      // v0.2.5: no validator, so each load downloads every script whole.
      let whole = 0;
      for (const path of scripts) whole += (await (await get(path, {})).arrayBuffer()).byteLength;
      const before = { requests: 2 * scripts.length, bytes: 2 * whole };
      // Now: a first load in gzip, then a reload that revalidates what is not immutable.
      const browser = new Map<string, [etag: string, control: string]>();
      let first = 0;
      for (const path of scripts) {
        const answer = await get(path, { "accept-encoding": "gzip, deflate, br, zstd" });
        first += (await answer.arrayBuffer()).byteLength;
        browser.set(path, [answer.headers.get("etag") ?? "", answer.headers.get("cache-control") ?? ""]);
      }
      let reloads = 0;
      let reloaded = 0;
      for (const [path, [etag, control]] of browser) {
        if (control.includes("immutable")) continue;
        reloads += 1;
        const answer = await get(path, { "accept-encoding": "gzip, deflate, br, zstd", "if-none-match": etag });
        expect(answer.status).toBe(304);
        reloaded += (await answer.arrayBuffer()).byteLength;
      }
      const after = { requests: scripts.length + reloads, bytes: first + reloaded };
      process.stderr.write(
        `tasks-board, two loads of ${scripts.length} scripts: v0.2.5 ${before.requests} requests, ` +
          `${before.bytes} bytes; now ${after.requests} requests, ${after.bytes} bytes\n`,
      );
      // The remote entry and every chunk whose name is not surely a content hash are asked again; none sends bytes.
      const revalidated = scripts.filter((path) => cacheControl(path) === REVALIDATE).length;
      expect([reloads, reloaded]).toEqual([revalidated, 0]);
      expect(reloads).toBeLessThan(scripts.length);
      expect(first * 2).toBeLessThan(whole);
    });
  });

  test("enabled_plugins_join_the_layout_of_people_they_reach", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      const ingest = await published(app, admin);
      const builder = user(["builder"]);
      const inputs = await app.get(builder, "/api/v1/platform/layout");
      const plugin = inputs.plugins[0];
      const digest: string = ingest.digest;
      const short = [...digest].slice(0, 12).join("");
      const entry = `/plugins/acme.board/remoteEntry.js?v=${short}`;
      expect(plugin.remote).toEqual({ name: "acme_board", entry });
      expect([plugin.version, plugin.status, plugin.digest]).toEqual(["1.0.0", "installed", digest]);
      expect(plugin.exposes).toEqual(manifest().exposes);
      const resolved = await app.get(builder, "/api/v1/platform/layout/resolved");
      expect(resolved.spaces[0].home).toBe("plugin:acme.board/main");
      expect(resolved.pages["plugin:acme.board/main"].component).toBe("plugin:acme.board/Board");
      const member = user(["member"]);
      expect((await app.get(member, "/api/v1/platform/layout")).plugins).toEqual([]);
      expect(await app.get(member, PLUGINS)).toEqual({ items: [], next_cursor: null });
      expect(await app.status(member, "GET", BOARD, null)).toBe(NOT_FOUND);
      expect((await app.get(builder, PLUGINS)).items[0].id).toBe("acme.board");
      expect((await app.get(builder, BOARD)).current_version).toBe("1.0.0");
      const all = await app.get(admin, PLUGINS);
      expect((all.items as Value[]).length).toBe(1);
      const renamed = { remote: { entry: "x/remote.js" }, exposes: {} };
      const bundle = tgz([
        ["omegastar-plugin.json", bytesOf(JSON.stringify(renamed))],
        ["x/remote.js", bytesOf("1")],
      ]);
      const [, second] = await upload(app, admin, ["application/gzip", bundle]);
      const next = (await app.get(builder, "/api/v1/platform/layout")).plugins[0];
      expect(next.remote.name).toBe("acme_board");
      expect((next.remote.entry as string).startsWith("/plugins/acme.board/x/remote.js?v=")).toBe(true);
      expect([next.version, (second.warnings as Value[]).length]).toEqual(["r2", 1]);
    });
  });

  test("an_upload_sharing_another_plugins_remote_name_is_stored_with_a_warning", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      // Without remote.name both ids give the container name acme_board_x.
      const add = async (id: string, body: [string, Uint8Array]): Promise<[number, Value]> => {
        const [status, , bytes] = await app.raw(admin, "POST", `${PLUGINS}/${id}/versions`, body);
        return [status, JSON.parse(new TextDecoder().decode(bytes))];
      };
      for (const id of ["acme.board-x", "acme.board.x", "acme.other"]) {
        await app.ok(admin, "PUT", `${PLUGINS}/${id}`, { name: id });
      }
      const [first, firstAnswer] = await add("acme.board-x", manifestOnly(null));
      expect([first, clashes(firstAnswer)]).toEqual([CREATED, []]);
      // v0.2.5 stored these silently; 0.3.0 stores them too and says which plugin has the name.
      for (const [name, version] of [[null, "1.0.0"], ["acme_board_x", "1.0.1"]] as const) {
        const [status, answer] = await add("acme.board.x", manifestOnly(name, version));
        expect(status).toBe(CREATED);
        expect(clashes(answer)).toEqual([
          "the plugin acme.board-x uses the federation name acme_board_x too, so only one of them loads in a " +
            "window; set another remote.name in omegastar-plugin.json, build the bundle again and upload it",
        ]);
      }
      const [own, ownAnswer] = await add("acme.board.x", manifestOnly("acme_board_dot_x", "2.0.0"));
      expect([own, clashes(ownAnswer)]).toEqual([CREATED, []]);
      // A remote entry by URL is checked too.
      const remote = { name: "acme_board_dot_x" };
      const byUrl = { url: "https://cdn.example.com/x/remoteEntry.js", manifest: { remote } };
      const viaUrl = await app.ok(admin, "POST", `${PLUGINS}/acme.other/versions`, byUrl);
      expect(clashes(viaUrl)).toHaveLength(1);
      // Its own versions never count: once the other plugin is gone, acme.board-x uploads without a warning.
      expect(await app.status(admin, "DELETE", `${PLUGINS}/acme.board.x`, null)).toBe(NO_CONTENT);
      const [next, nextAnswer] = await add("acme.board-x", manifestOnly("acme_board_x", "2.0.0"));
      expect([next, clashes(nextAnswer)]).toEqual([CREATED, []]);
    });
  });

  test("plugin_ids_names_and_admin_rights_are_checked", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      const names: [string, string][] = [
        ["Acme", "Board"],
        ["acme", "Board"],
        ["acme.b.c.d.e", "Board"],
        ["acme.board", " "],
      ];
      for (const [id, name] of names) {
        const refused = await app.refusal(admin, "PUT", `${PLUGINS}/${id}`, { name });
        expect(refused, id).toEqual(pair(BAD_REQUEST, "invalid_spec"));
      }
      const builder = user(["builder", "platform:write"]);
      expect(await app.status(builder, "PUT", BOARD, { name: "B" })).toBe(FORBIDDEN);
      expect((await upload(app, admin, ["application/gzip", firstBundle()]))[0]).toBe(NOT_FOUND);
      expect(await app.status(admin, "PATCH", BOARD, {})).toBe(NOT_FOUND);
      await registered(app, admin);
      const renamed = await app.ok(admin, "PUT", BOARD, { name: "Big board", icon: "grid" });
      expect([renamed.name, renamed.icon]).toEqual(["Big board", "grid"]);
      expect((await upload(app, builder, ["application/gzip", firstBundle()]))[0]).toBe(FORBIDDEN);
      expect(await app.status(builder, "PATCH", BOARD, { enabled: false })).toBe(FORBIDDEN);
      expect(await app.status(builder, "DELETE", BOARD, null)).toBe(FORBIDDEN);
      for (const uri of [PLUGINS, BOARD]) {
        expect(await app.status(Actor.anonymous(), "GET", uri, null)).toBe(UNAUTHORIZED);
      }
      expect(await fileStatus(app, Actor.anonymous(), "remoteEntry.js")).toBe(NOT_FOUND);
    });
  });

  test("bad_uploads_are_refused_and_store_nothing", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await registered(app, admin);
      const badManifest = tgz([["omegastar-plugin.json", bytesOf('{"version": 1}')]]);
      const badVersion = tgz([["omegastar-plugin.json", bytesOf('{"version": "../1"}')]]);
      const uploads: [[string, Uint8Array], string][] = [
        [["application/octet-stream", bytesOf("not an archive")], "invalid_spec"],
        [["application/gzip", badManifest], "invalid_spec"],
        [["application/gzip", badVersion], "invalid_spec"],
        [form("other", bytesOf("x")), "invalid_input"],
        [["multipart/form-data; boundary=zz", bytesOf("garbage")], "invalid_input"],
      ];
      for (const [body, code] of uploads) {
        const [status, error] = await upload(app, admin, body);
        expect([status, error.error.code], JSON.stringify(error)).toEqual([BAD_REQUEST, code]);
      }
      const big = tgz([["a.js", new Uint8Array(1_100_000).fill(7)]]);
      await app.ok(admin, "PUT", "/api/v1/platform/settings/plugins.max_bundle_mb", { value: 1 });
      const [status, error] = await upload(app, admin, ["application/gzip", big]);
      expect(status).toBe(BAD_REQUEST);
      expect((error.error.message as string).includes("max_bundle_mb"), JSON.stringify(error)).toBe(true);
      expect((await app.get(admin, BOARD)).versions).toEqual([]);
      expect(await app.actions("platform/plugins/%")).toEqual(["platform.plugin.put"]);
    });
  });

  test("remote_urls_follow_the_host_setting", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await registered(app, admin);
      const url = "https://cdn.example.com/acme/remoteEntry.js";
      const withManifest = { url, manifest: manifest() };
      const added = await app.ok(admin, "POST", VERSIONS, withManifest);
      expect([added.version, added.warnings]).toEqual(["1.0.0", []]);
      await app.ok(admin, "PATCH", BOARD, { enabled: true, audience: { everyone: true } });
      const plugin = (await app.get(user([]), "/api/v1/platform/layout")).plugins[0];
      expect([plugin.remote.entry, plugin.exposes["./Board"].kind]).toEqual([url, "page"]);
      const shown = await app.get(admin, BOARD);
      expect(shown.versions[0].source).toEqual({ kind: "url", url });
      const hosts = { value: ["plugins.example.org", "127.0.0.1"] };
      await app.ok(admin, "PUT", "/api/v1/platform/settings/plugins.url_hosts", hosts);
      const refusals = [{ url }, { url: "ftp://plugins.example.org/x.js" }, { url: "https:///x.js" }];
      for (const body of refusals) {
        expect(await app.refusal(admin, "POST", VERSIONS, body), JSON.stringify(body)).toEqual(
          pair(BAD_REQUEST, "invalid_input"),
        );
      }
      const unreachable = { url: "http://127.0.0.1:9/acme/remoteEntry.js" };
      const fetched = await app.ok(admin, "POST", VERSIONS, unreachable);
      expect(fetched.version).toBe("r2");
      expect(
        (fetched.warnings[0] as string).startsWith("no manifest read next to the entry"),
        JSON.stringify(fetched),
      ).toBe(true);
      const current = await app.get(admin, BOARD);
      expect([current.current_version, current.contributes]).toEqual(["r2", {}]);
    });
  });

  test("manifests_are_read_next_to_a_remote_entry", async () => {
    await withApp(async (app) => {
      const served = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          const path = new URL(request.url).pathname;
          if (request.method === "GET" && path === "/acme/omegastar-plugin.json") return Response.json(manifest());
          return new Response(null, { status: 404 });
        },
      });
      try {
        const port = served.port;
        const admin = user(["admin"]);
        await registered(app, admin);
        const read = { url: `http://127.0.0.1:${port}/acme/remoteEntry.js` };
        const added = await app.ok(admin, "POST", VERSIONS, read);
        expect([added.version, added.warnings]).toEqual(["1.0.0", []]);
        expect((await app.get(admin, BOARD)).contributes).toEqual(manifest().contributes);
        const missing = { url: `http://127.0.0.1:${port}/other/remoteEntry.js` };
        const fallback = await app.ok(admin, "POST", VERSIONS, missing);
        expect(fallback.version).toBe("r2");
        const warning: string = fallback.warnings[0];
        expect(warning.includes("HTTP 404"), warning).toBe(true);
      } finally {
        await served.stop(true);
      }
    });
  });

  test("a_group_audience_reaches_its_members_and_their_keys", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await published(app, admin);
      await app.ok(admin, "PATCH", BOARD, { audience: { groups: ["/departments/engineering"] } });
      for (const actor of [ada(), adaKey()]) {
        const who = JSON.stringify(actor);
        const listed = await app.get(actor, PLUGINS);
        expect(listed.items[0].id, who).toBe("acme.board");
        expect(await app.status(actor, "GET", BOARD, null)).toBe(OK);
        expect(await fileStatus(app, actor, "remoteEntry.js")).toBe(OK);
        const inputs = await app.get(actor, "/api/v1/platform/layout");
        expect(inputs.plugins[0].id, who).toBe("acme.board");
      }
      const builder = user(["builder"]);
      expect(await app.get(builder, PLUGINS)).toEqual({ items: [], next_cursor: null });
      expect(await app.status(builder, "GET", BOARD, null)).toBe(NOT_FOUND);
      expect((await app.get(builder, "/api/v1/platform/layout")).plugins).toEqual([]);
    });
  });

  test("hosted_plugins_register_switch_and_go", async () => {
    await withApp(async (app) => {
      const audience: Audience = { ...defaultAudience(), roles: ["hello:read"] };
      const parsed: Manifest = ManifestSchema.parse(manifest());
      const hosted = (version: string): HostedPlugin => ({
        id: "service.hello",
        name: "Hello",
        description: "A service module",
        entry: `/modules/hello/ui/remoteEntry.js?v=${version}`,
        version,
        manifest: parsed,
        audience,
      });
      await registerHosted(app.state, hosted("1.0.0"));
      await registerHosted(app.state, hosted("1.0.0"));
      await registerHosted(app.state, hosted("1.1.0"));
      const reader = user(["hello:read"]);
      const inputs = await app.get(reader, "/api/v1/platform/layout");
      expect(inputs.plugins[0].remote.entry).toBe("/modules/hello/ui/remoteEntry.js?v=1.1.0");
      expect(inputs.plugins[0].version).toBe("1.1.0");
      const other = user(["people:read"]);
      const none = await app.get(other, "/api/v1/platform/layout");
      expect(none.plugins).toEqual([]);
      const admin = user(["admin"]);
      const listed = await app.get(admin, "/api/v1/platform/plugins/service.hello");
      expect(listed.enabled).toBe(true);
      expect(listed.description).toBe("A service module");
      expect((listed.versions as Value[]).length).toBe(2);
      await setHostedState(app.state, "service.hello", "disabled");
      const off = await app.get(reader, "/api/v1/platform/layout");
      expect(off.plugins).toEqual([]);
      await setHostedState(app.state, "service.hello", "enabled");
      const on = await app.get(reader, "/api/v1/platform/layout");
      expect(on.plugins[0].id).toBe("service.hello");
      await removeHosted(app.state, "service.hello");
      expect(await app.status(admin, "GET", "/api/v1/platform/plugins/service.hello", null)).toBe(NOT_FOUND);
    });
  });

  // The Rust tests do not cover this order.
  // For `put` and `patch`, axum ran the actor, path and JSON-body extractors before handler checks.
  // `add_version` took the raw request. It checked rights and the plugin before reading the body.
  test("bodies_are_read_in_the_order_each_handler_took_them", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      const builder = user(["builder", "platform:write"]);
      const send = async (who: Actor, method: string, uri: string, text: string, type = "application/json") => {
        const [status, , bytes] = await app.raw(who, method, uri, [type, bytesOf(text)]);
        const error = JSON.parse(new TextDecoder().decode(bytes)).error;
        return [status, error.code, error.message];
      };
      // A body that does not read: 400 `invalid_body`; the message follows the JSON reader, only its presence counts.
      const unread = async (who: Actor, method: string, uri: string, text: string, type = "application/json") => {
        const [status, code, message] = await send(who, method, uri, text, type);
        expect(message).toEqual(expect.stringMatching(/./));
        return [status, code];
      };
      expect(await unread(builder, "PUT", BOARD, "{}")).toEqual([400, "invalid_body"]);
      expect(await unread(Actor.anonymous(), "PUT", `${PLUGINS}/Acme`, '{"name":7}')).toEqual([400, "invalid_body"]);
      expect(await unread(admin, "PUT", `${PLUGINS}/Acme`, "[")).toEqual([400, "invalid_body"]);
      expect(await unread(builder, "PATCH", `${PLUGINS}/acme.none`, '{"enabled":"yes"}')).toEqual([400, "invalid_body"]);
      expect(await unread(admin, "PATCH", `${PLUGINS}/acme.none`, '{"audience":{"roles":"x"}}')).toEqual([400, "invalid_body"]);
      expect(await unread(builder, "PATCH", BOARD, "{}", "text/plain")).toEqual([400, "invalid_body"]);
      // Once the body reads: rights, then the id, then the plugin.
      expect(await app.refusal(builder, "PUT", `${PLUGINS}/Acme`, { name: "B" })).toEqual(pair(FORBIDDEN, "forbidden"));
      expect(await app.refusal(admin, "PUT", `${PLUGINS}/Acme`, { name: " " })).toEqual(pair(BAD_REQUEST, "invalid_spec"));
      expect(await app.refusal(builder, "PATCH", `${PLUGINS}/acme.none`, {})).toEqual(pair(FORBIDDEN, "forbidden"));
      expect(await app.refusal(admin, "PATCH", `${PLUGINS}/acme.none`, {})).toEqual(pair(NOT_FOUND, "not_found"));
      // A version upload: rights first, then the plugin, and only then the body.
      const garbage = (who: Actor, uri: string) => send(who, "POST", uri, "garbage", "multipart/form-data");
      expect((await garbage(builder, VERSIONS)).slice(0, 2)).toEqual([FORBIDDEN, "forbidden"]);
      expect((await garbage(admin, VERSIONS)).slice(0, 2)).toEqual([NOT_FOUND, "not_found"]);
      await registered(app, admin);
      // Our own `bundle: ` prefix, then the multipart reader's text (not compared).
      const [boundaryStatus, boundaryCode, boundaryMessage] = await garbage(admin, VERSIONS);
      expect([boundaryStatus, boundaryCode]).toEqual([BAD_REQUEST, "invalid_input"]);
      expect(boundaryMessage).toStartWith("bundle: ");
      expect(await unread(admin, "POST", VERSIONS, '{"manifest":null}')).toEqual([BAD_REQUEST, "invalid_body"]);
      expect(await app.actions("platform/plugins/%")).toEqual(["platform.plugin.put"]);
    });
  });

  // Not in the Rust suite: the upload is read as axum's `Multipart` read it (multer), field by field.
  test("uploads_take_the_first_bundle_or_file_field_of_a_form", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await registered(app, admin);
      const second = tgz([["remoteEntry.js", bytesOf("2")]]);
      const third = tgz([["remoteEntry.js", bytesOf("3")]]);
      // Fields before the archive are skipped; `file` is the archive too; a later `bundle` is never read.
      const fields: [string, Uint8Array][] = [
        ["note", bytesOf("first")],
        ["file", firstBundle()],
        ["bundle", bytesOf("not read")],
      ];
      const [status, first] = await upload(app, admin, formOf(fields));
      expect([status, first.version]).toEqual([CREATED, "1.0.0"]);
      const [secondStatus, two] = await upload(app, admin, formOf([["bundle", second], ["file", third]]));
      expect([secondStatus, two.version]).toEqual([CREATED, "r2"]);
      const versions = (await app.get(admin, BOARD)).versions as Value[];
      expect(versions.map((v) => v.version)).toEqual(["r2", "1.0.0"]);
      // Each refusal is 400 `invalid_input` on the `bundle` field, with our `bundle: ` prefix. The module's own text
      // is compared; `null` marks the multipart reader's text, whose wording is not.
      const refusals: [[string, Uint8Array], string | null][] = [
        [["multipart/form-data", bytesOf("x")], null],
        [["multipart/form-data; boundary=zz", bytesOf("garbage")], null],
        [formOf([["other", bytesOf("x")]]), "send the archive in a form field named bundle"],
        [
          ["multipart/form-data; boundary=b0undary", bytesOf('--b0undary\r\nContent-Disposition: form-data; name="bundle"\r\n\r\nabc')],
          null,
        ],
      ];
      for (const [body, message] of refusals) {
        const [refused, error] = await upload(app, admin, body);
        expect([refused, error.error.code, Object.keys(error.error.fields)]).toEqual([BAD_REQUEST, "invalid_input", ["bundle"]]);
        expect(error.error.message).toBe(`bundle: ${error.error.fields.bundle}`);
        expect(error.error.fields.bundle).toEqual(message ?? expect.stringMatching(/./));
      }
      expect(await app.actions("platform/plugins/%")).toEqual([
        "platform.plugin.put",
        "platform.plugin.version_add",
        "platform.plugin.version_add",
      ]);
    });
  });

  // The Rust suite does not cover these cases.
  // The upload route's 200 MiB limit counts bytes read by the handler, as axum's `DefaultBodyLimit` did.
  // The request may exceed the limit if its archive field ends first; the remaining body is not read.
  // An archive field that crosses the limit is refused.
  test("uploads_count_the_bytes_they_read_against_the_limit", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await registered(app, admin);
      const limit = 200 * 1024 * 1024;
      const head = Buffer.concat([
        formPart("bundle", firstBundle()),
        bytesOf('\r\n--b0undary\r\nContent-Disposition: form-data; name="padding"\r\n\r\n'),
      ]);
      const big = streamOf(head, limit + 1024 * 1024);
      const [status, bytes] = await app.streamed(admin, "POST", VERSIONS, FORM_TYPE, big.stream);
      expect([status, JSON.parse(new TextDecoder().decode(bytes)).version]).toEqual([CREATED, "1.0.0"]);
      expect(big.pulled()).toBeLessThan(4 * 1024 * 1024);
      // An archive field running past the limit.
      const over = streamOf(bytesOf('--b0undary\r\nContent-Disposition: form-data; name="bundle"\r\n\r\n'), limit + 1);
      const [refused, answer] = await app.streamed(admin, "POST", VERSIONS, FORM_TYPE, over.stream);
      const error = JSON.parse(new TextDecoder().decode(answer)).error;
      // The body reader's text is not compared: 400 `invalid_input` on the `bundle` field, with our prefix.
      expect([refused, error.code, Object.keys(error.fields)]).toEqual([BAD_REQUEST, "invalid_input", ["bundle"]]);
      expect(error.fields.bundle).toEqual(expect.stringMatching(/./));
      expect(error.message).toBe(`bundle: ${error.fields.bundle}`);
      expect(over.pulled()).toBeLessThan(limit + 2 * CHUNK);
      // A raw archive over the limit.
      const raw = streamOf(gzipHead(), limit + 1);
      const [rawStatus, rawAnswer] = await app.streamed(admin, "POST", VERSIONS, "application/gzip", raw.stream);
      const rawError = JSON.parse(new TextDecoder().decode(rawAnswer)).error;
      expect([rawStatus, rawError.code]).toEqual([BAD_REQUEST, "invalid_input"]);
      expect(rawError.message).toStartWith("bundle: ");
      expect((await app.get(admin, BOARD)).versions.map((v: Value) => v.version)).toEqual(["1.0.0"]);
    });
  });
});

const FORM_TYPE = "multipart/form-data; boundary=b0undary";
const CHUNK = 1024 * 1024;

/// One part of a `b0undary` form, without the line break that ends it.
function formPart(field: string, bytes: Uint8Array): Buffer {
  const head = bytesOf(`--b0undary\r\nContent-Disposition: form-data; name="${field}"\r\n\r\n`);
  return Buffer.concat([head, bytes]);
}

/// A `multipart/form-data` body with these fields in order.
function formOf(fields: [string, Uint8Array][]): [string, Uint8Array] {
  const parts = fields.map(([field, bytes], i) => Buffer.concat([bytesOf(i === 0 ? "" : "\r\n"), formPart(field, bytes)]));
  return [FORM_TYPE, new Uint8Array(Buffer.concat([...parts, bytesOf("\r\n--b0undary--\r\n")]))];
}

/// The first bytes of a gzip stream (a raw archive is told apart by them).
function gzipHead(): Uint8Array {
  return new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]);
}

/// A body of `total` bytes, `head` and then zeros, made one 1 MiB chunk at a time as the reader pulls; `pulled`
/// tells how many bytes were made.
function streamOf(head: Uint8Array, total: number): { stream: ReadableStream<Uint8Array>; pulled: () => number } {
  let made = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (made >= total) {
        controller.close();
        return;
      }
      const size = Math.min(CHUNK, total - made);
      const chunk = new Uint8Array(size);
      if (made < head.length) chunk.set(head.subarray(made, made + size));
      made += size;
      controller.enqueue(chunk);
    },
  });
  return { stream, pulled: () => made };
}
