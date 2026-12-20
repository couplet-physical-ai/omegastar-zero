import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NIL_UUID, OmzError } from "../../../../core/index.ts";
import { spec } from "../../index.ts";
import { ANA, BO, CHEN, person, RW, TestDb, user } from "../search/fixture.ts";
import { insert, MAX_UPLOAD_BYTES, type Upload } from "./index.ts";
import { Swept, sweep, sweepDir } from "./orphan.ts";

// oxlint-disable-next-line typescript/no-explicit-any
type Any = any;

const BOUNDARY = "omz-attachments";
const PNG_1X2 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 2, 8, 6,
  0, 0, 0, 0, 0, 0, 0,
]);
const text = (value: string) => new TextEncoder().encode(value);

function form(page: string, filename: string, contentType: string, bytes: Uint8Array): Request {
  const head = text(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="note"\r\n\r\nignored\r\n` +
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
  );
  const tail = text(`\r\n--${BOUNDARY}--\r\n`);
  const body = new Uint8Array(head.length + bytes.length + tail.length);
  body.set(head, 0);
  body.set(bytes, head.length);
  body.set(tail, head.length + bytes.length);
  return new Request(`http://localhost/api/v1/docs/pages/${page}/attachments`, {
    method: "POST",
    headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}` },
    body,
  });
}

function get(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${path}`, { headers });
}

async function failure(result: Promise<unknown>): Promise<OmzError> {
  try {
    await result;
  } catch (error) {
    if (error instanceof OmzError) return error;
    throw error;
  }
  throw new Error("called unwrap_err on Ok");
}

describe("attachments pg", () => {
  test("uploads are typed deduplicated and served after an access check", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [
        [person(ANA), 3],
        [person(BO), 1],
      ]);
      const page = await db.page(eng, "Plan", "");
      let [status, made]: [number, Any] = await db.call(
        user(ANA, RW),
        form(page, "../notes.txt", "text/plain", text("hello")),
      );
      expect(status).toBe(201);
      expect([made.filename, made.mime, made.size]).toEqual(["notes.txt", "text/plain", 5]);
      expect(made.created_by.name).toBe("Ana");
      const id: string = made.id;
      expect(made.url).toBe(`/api/v1/docs/attachments/${id}/content`);
      const [againStatus, again]: [number, Any] = await db.call(
        user(ANA, RW),
        form(page, "other.txt", "text/plain", text("hello")),
      );
      expect([againStatus, again.id]).toEqual([200, id]);
      const [, image]: [number, Any] = await db.call(user(ANA, RW), form(page, "pic.html", "text/html", PNG_1X2));
      expect([image.mime, image.width, image.height]).toEqual(["image/png", 1, 2]);
      const [, svg]: [number, Any] = await db.call(
        user(ANA, RW),
        form(page, "x.svg", "image/svg+xml", text("<svg onload=alert(1)/>")),
      );
      expect(svg.mime).toBe("application/octet-stream");

      const response = await db.respond(user(BO, RW), get(`/api/v1/docs/attachments/${id}/content`));
      expect(response.status).toBe(200);
      const headers = response.headers;
      expect(headers.get("content-type")).toBe("text/plain");
      expect(headers.get("content-disposition")?.startsWith("attachment;")).toBe(true);
      expect(headers.get("x-content-type-options")).toBe("nosniff");
      expect(headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(text("hello"));
      const tag = headers.get("etag") ?? "";
      const cached = get(`/api/v1/docs/attachments/${id}/content`, { "if-none-match": tag });
      expect((await db.respond(user(BO, RW), cached)).status).toBe(304);
      const imageId: string = image.id;
      const inline = await db.respond(user(BO, RW), get(`/api/v1/docs/attachments/${imageId}/content`));
      expect(inline.headers.get("content-disposition")?.startsWith("inline;")).toBe(true);
      const forced = await db.respond(
        user(BO, RW),
        get(`/api/v1/docs/attachments/${imageId}/content?download=true`),
      );
      expect(forced.headers.get("content-disposition")?.startsWith("attachment;")).toBe(true);
      const blob: string = image.blob_id;
      const byFile = await db.respond(user(BO, RW), get(`/api/v1/docs/pages/${page}/files/${blob}`));
      expect(byFile.status).toBe(200);
      const other = await db.page(eng, "Other", "");
      [status] = await db.get(user(BO, RW), `/api/v1/docs/pages/${other}/files/${blob}`);
      expect(status).toBe(404);

      [status] = await db.get(user(CHEN, RW), `/api/v1/docs/attachments/${id}/content`);
      expect(status).toBe(404);
      [status] = await db.get(user(CHEN, RW), `/api/v1/docs/pages/${page}/files/${blob}`);
      expect(status).toBe(404);
      [status] = await db.get(user(BO, RW), `/api/v1/docs/attachments/${NIL_UUID}/content`);
      expect(status).toBe(404);
      [status] = await db.get(user(BO, []), `/api/v1/docs/attachments/${id}/content`);
      expect(status).toBe(403);
      let listed: Any;
      [status, listed] = await db.get(user(BO, RW), `/api/v1/docs/pages/${page}/attachments?limit=2`);
      expect([status, listed.items.length]).toEqual([200, 2]);
      expect(listed.items[0].id).toBe(svg.id);
      const [, rest]: [number, Any] = await db.get(
        user(BO, RW),
        `/api/v1/docs/pages/${page}/attachments?cursor=${listed.next_cursor}`,
      );
      expect([rest.items[0].id, rest.next_cursor]).toEqual([id, null]);
      [status] = await db.get(user(CHEN, RW), `/api/v1/docs/pages/${page}/attachments`);
      expect(status).toBe(404);
    } finally {
      await db.close();
    }
  }, 60_000);

  test("editors upload and delete and deleted bytes come back", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [
        [person(ANA), 3],
        [person(BO), 1],
      ]);
      const page = await db.page(eng, "Plan", "");
      let [status, body]: [number, Any] = await db.call(user(BO, RW), form(page, "a.txt", "text/plain", text("x")));
      expect(status).toBe(403);
      [status] = await db.call(user(CHEN, RW), form(page, "a.txt", "text/plain", text("x")));
      expect(status).toBe(404);
      [status] = await db.call(user(ANA, ["docs:read"]), form(page, "a.txt", "text/plain", text("x")));
      expect(status).toBe(403);
      const empty = new Request(`http://localhost/api/v1/docs/pages/${page}/attachments`, {
        method: "POST",
        headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}` },
        body: `--${BOUNDARY}--\r\n`,
      });
      [status, body] = await db.call(user(ANA, RW), empty);
      expect([status, body.error.code]).toEqual([400, "docs_upload_invalid"]);
      const [, made]: [number, Any] = await db.call(user(ANA, RW), form(page, "a.txt", "text/plain", text("x")));
      const id: string = made.id;
      const remove = async (who: string) =>
        (
          await db.call(
            user(who, RW),
            new Request(`http://localhost/api/v1/docs/attachments/${id}`, { method: "DELETE" }),
          )
        )[0];
      expect(await remove(BO)).toBe(403);
      expect(await remove(CHEN)).toBe(404);
      expect(await remove(ANA)).toBe(204);
      expect(await remove(ANA)).toBe(404);
      [status] = await db.get(user(ANA, RW), `/api/v1/docs/attachments/${id}/content`);
      expect(status).toBe(404);
      let back: Any;
      [status, back] = await db.call(user(ANA, RW), form(page, "b.txt", "text/plain", text("x")));
      expect([status, back.id]).toEqual([200, id]);
      const actions = (
        (await db.state
          .db()
          .sql.unsafe("SELECT action FROM omz.audit_log WHERE target = $1 ORDER BY id", [
            `attachment:${id}`,
          ])) as unknown as { action: string }[]
      ).map((row) => row.action);
      expect(actions).toEqual(["docs.attachment_created", "docs.attachment_deleted", "docs.attachment_restored"]);
      await db.exec(`UPDATE omz.docs_spaces SET archived_at = now() WHERE id = '${eng.id}'`);
      [status] = await db.call(user(ANA, RW), form(page, "c.txt", "text/plain", text("y")));
      expect(status).toBe(409);
    } finally {
      await db.close();
    }
  }, 60_000);

  test("uploads stop at sixty four mebibytes", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [[person(ANA), 3]]);
      const page = await db.page(eng, "Plan", "");
      const big = new Uint8Array(MAX_UPLOAD_BYTES + 1).fill(0x61);
      const [status, body]: [number, Any] = await db.call(
        user(ANA, RW),
        form(page, "big.bin", "application/octet-stream", big),
      );
      expect([status, body.error.code]).toEqual([413, "docs_upload_too_large"]);
      const ana = await db.caller(ANA, RW);
      const upload: Upload = { filename: null, content_type: null, bytes: big };
      expect((await failure(insert(db.state, ana, page, upload))).status()).toBe(413);
      const fits: Upload = { filename: null, content_type: null, bytes: new Uint8Array(MAX_UPLOAD_BYTES).fill(0x62) };
      const [created, attachment] = await insert(db.state, ana, page, fits);
      expect(created).toBe(true);
      expect([attachment.size, attachment.filename]).toEqual([MAX_UPLOAD_BYTES, "file"]);
    } finally {
      await db.close();
    }
  }, 120_000);

  test("the sweep deletes only old unnamed files and bytes", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [[person(ANA), 3]]);
      const page = await db.page(eng, "Plan", "");
      const doomed = await db.page(eng, "Doomed", "");
      const ana = await db.caller(ANA, RW);
      const upload = (bytes: string): Upload => ({ filename: "f", content_type: null, bytes: text(bytes) });
      await insert(db.state, ana, page, upload("kept"));
      await insert(db.state, ana, doomed, upload("shared"));
      await insert(db.state, ana, page, upload("shared"));
      await insert(db.state, ana, doomed, upload("lonely"));
      await db.exec(`DELETE FROM omz.docs_pages WHERE id = '${doomed}'`);
      expect(await sweep(db.state, 3_600_000)).toEqual(Swept.default());
      await db.exec(
        "UPDATE omz.docs_files SET created_at = now() - interval '2 hours'; " +
          "UPDATE omz.docs_blobs SET created_at = now() - interval '2 hours';",
      );
      const swept = await sweep(db.state, 3_600_000);
      expect([swept.files, swept.blobs]).toEqual([2, 1]);
      const left = (
        (await db.state
          .db()
          .sql.unsafe("SELECT convert_from(bytes, 'UTF8') AS t FROM omz.docs_blobs ORDER BY 1")) as unknown as {
          t: string;
        }[]
      ).map((row) => row.t);
      expect(left).toEqual(["kept", "shared"]);
      expect(await sweep(db.state, 0)).toEqual(Swept.default());
    } finally {
      await db.close();
    }
  }, 60_000);

  test("the upload form is multipart in the spec", () => {
    const doc = spec().openapi() as Any;
    const post = doc.paths["/api/v1/docs/pages/{id}/attachments"].post;
    expect(post.operationId).toBe("docs.attachment_upload");
    expect(typeof post.requestBody.content["multipart/form-data"]).toBe("object");
  }, 60_000);

  test("the disk sweep keeps named young and foreign files", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    const dir = await mkdtemp(join(tmpdir(), "omz-docs-sweep-"));
    try {
      const [named, lonely] = ["aa".repeat(32), "bb".repeat(32)];
      const shard = join(dir, "aa");
      await mkdir(shard);
      for (const name of [named, lonely, "notes.txt"]) {
        await writeFile(join(shard, name), "x");
      }
      await writeFile(join(dir, "stray"), "x");
      await db.exec(
        `INSERT INTO omz.docs_files (sha256, size_bytes, content_type, store) \
VALUES ('\\x${named}', 1, 'a', 'fs'), ('\\x${lonely}', 1, 'a', 'pg')`,
      );
      const conn = db.state.db().sql;
      const hour = 3_600_000;
      expect(await sweepDir(conn, dir, hour)).toBe(0);
      expect(await sweepDir(conn, dir, 0)).toBe(1);
      expect(existsSync(join(shard, named))).toBe(true);
      expect(existsSync(join(shard, lonely))).toBe(false);
      expect(existsSync(join(shard, "notes.txt"))).toBe(true);
      expect(existsSync(join(dir, "stray"))).toBe(true);
      expect(await sweepDir(conn, join(dir, "missing"), 0)).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await db.close();
    }
  }, 60_000);

  test("a v1 attachment link still serves the bytes to readers only", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [
        [person(ANA), 3],
        [person(BO), 1],
      ]);
      const page = await db.page(eng, "Plan", "");
      const [, made]: [number, Any] = await db.call(user(ANA, RW), form(page, "pic.png", "image/png", PNG_1X2));
      const old = `/api/v1/docs/attachments/${made.id}`;
      const response = await db.respond(user(BO, RW), get(old));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG_1X2);
      const [status] = await db.get(user(CHEN, RW), old);
      expect(status).toBe(404);
    } finally {
      await db.close();
    }
  }, 60_000);
});
