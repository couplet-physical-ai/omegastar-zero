// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import "./test-support.ts";

import { describe, expect, test } from "bun:test";

import { connect } from "node:net";

import { Hono } from "hono";

import { type OmzEnv, onError } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import sign17000 from "./migrations/17000_sign.sql" with { type: "text" };
import sign17001 from "./migrations/17001_sign_nda.sql" with { type: "text" };

import type { Disposition } from "./files.ts";

const { expiryDays, fileName, forget, pdfResponse, rfc3339, routes, shares, stored, token } = await import("./files.ts");

describe("files", () => {
  test("file names come from titles", () => {
    expect(fileName("Mutual NDA", "signed")).toBe("Mutual NDA (signed).pdf");
    expect(fileName('a/b"c', "original")).toBe("a-b-c.pdf");
    expect(fileName("///", "certificate")).toBe("document (certificate).pdf");
  });

  test("shares last one to ninety days and have long tokens", () => {
    expect(expiryDays(null)).toBe(7);
    expect(expiryDays(90)).toBe(90);
    expect(() => expiryDays(0)).toThrow();
    expect(() => expiryDays(91)).toThrow();
    const one = token();
    expect(one.length).toBe(32);
    expect(one).not.toBe(token());
  });

  test("timestamps read as chrono's to_rfc3339", () => {
    expect(rfc3339("2026-12-19T10:00:00.123456Z")).toBe("2026-12-19T10:00:00.123456+00:00");
    expect(rfc3339("2026-12-19T10:00:00Z")).toBe("2026-12-19T10:00:00+00:00");
  });

  test("kept copies and share links round-trip through PostgreSQL, ids bound as numbers", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const state = testState([]);
    await state.attachDb(await temp.connect());
    try {
      const sql = state.db().sql;
      await sql.unsafe("CREATE TABLE omz.people (id uuid PRIMARY KEY, name text NOT NULL, email text NOT NULL)");
      await sql.unsafe(sign17000);
      await sql.unsafe(sign17001);
      const owner = "0193b6f0-0000-7000-8000-000000000001";
      await sql.unsafe("INSERT INTO omz.people (id, name, email) VALUES ($1, 'Ada', 'ada@example.com')", [owner]);
      const pdf = Buffer.from("%PDF-1.7 signed");
      // A plain JS number bound to the bigint `document_id`, as every handler does.
      await sql.unsafe(
        "INSERT INTO omz.sign_files (document_id, kind, owner_id, title, bytes, sha256) VALUES ($1, $2, $3, $4, $5, $6)",
        [7, "signed", owner, "Mutual NDA", pdf, "abc"],
      );
      await sql.unsafe(
        "INSERT INTO omz.sign_files (document_id, kind, owner_id, title, bytes, sha256, stored_at) \
VALUES ($1, 'certificate', $2, 'Mutual NDA', $3, 'def', '2026-12-19 10:00:00.123456+00')",
        [7, owner, Buffer.from("%PDF-cert")],
      );
      const files = await stored(state, 7);
      expect(files.map((f) => [f.kind, f.size, f.sha256])).toEqual([
        ["signed", pdf.length, "abc"],
        ["certificate", 9, "def"],
      ]);
      expect(files[1]?.stored_at).toBe("2026-12-19T10:00:00.123456+00:00");

      await sql.unsafe(
        "INSERT INTO omz.sign_shares (id, document_id, token, created_by, expires_at) VALUES ($1, $2, $3, $4, $5)",
        ["0193b6f0-0000-7000-8000-0000000000aa", 7, "tok-live", owner, "2999-01-01T00:00:00Z"],
      );
      await sql.unsafe(
        "INSERT INTO omz.sign_shares (id, document_id, token, created_by, expires_at, revoked_at) \
VALUES ($1, $2, $3, $4, now() + interval '1 day', now())",
        ["0193b6f0-0000-7000-8000-0000000000bb", 7, "tok-revoked", owner],
      );
      const links = await shares(state, 7);
      expect(links.length).toBe(2);
      const live = links.find((l) => l.id === "0193b6f0-0000-7000-8000-0000000000aa");
      expect(live?.url.endsWith("/api/v1/sign/shared/tok-live")).toBe(true);
      expect(live?.expires_at).toBe("2999-01-01T00:00:00+00:00");
      expect(live?.revoked_at).toBeNull();
      expect(live?.created_by).toEqual({ person_id: owner, name: "Ada", email: "ada@example.com" });
      expect(live?.views).toBe(0);

      const app = new Hono<OmzEnv>();
      app.onError(onError);
      app.route("/", routes(state));
      const opened = await app.request("/api/v1/sign/shared/tok-live?download=1");
      expect(opened.status).toBe(200);
      expect(opened.headers.get("content-type")).toBe("application/pdf");
      expect(opened.headers.get("content-disposition")).toBe('attachment; filename="Mutual NDA (signed).pdf"');
      expect(opened.headers.get("cache-control")).toBe("private, no-store");
      expect(Buffer.from(await opened.arrayBuffer()).equals(pdf)).toBe(true);
      const inline = await app.request("/api/v1/sign/shared/tok-live?download=0");
      expect(inline.headers.get("content-disposition")).toBe('inline; filename="Mutual NDA (signed).pdf"');
      const [counted] = await sql.unsafe("SELECT views FROM omz.sign_shares WHERE token = 'tok-live'");
      expect(counted?.views).toBe(2);
      const revoked = await app.request("/api/v1/sign/shared/tok-revoked");
      expect(revoked.status).toBe(404);
      expect(revoked.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await revoked.text()).toBe("This link has expired or was revoked. Ask the sender for a new one.\n");

      await forget(state, 7);
      expect(await stored(state, 7)).toEqual([]);
      expect(await shares(state, 7)).toEqual([]);
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });
});

/** The raw bytes of the `content-disposition` value a real listener writes for `response`. */
async function dispositionBytes(response: () => Response): Promise<Buffer> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: response });
  try {
    const socket = connect(server.port ?? 0, "127.0.0.1");
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    const ended = new Promise((resolve) => socket.on("end", resolve));
    socket.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    await ended;
    const head = Buffer.concat(chunks).toString("latin1").split("\r\n\r\n")[0] ?? "";
    const line = head.split("\r\n").find((l) => l.toLowerCase().startsWith("content-disposition:")) ?? "";
    return Buffer.from(line.slice(line.indexOf(":") + 1).trim(), "latin1");
  } finally {
    server.stop(true);
  }
}

describe("pdfResponse", () => {
  // v0.2.5 wrote `<kind>; filename="<name without quotes>"` with the name's UTF-8 bytes as they are.
  test("the file name goes out as v0.2.5 wrote it, letters above U+00FF included", async () => {
    const cases: [string, Disposition, string][] = [
      ['R\u00e9sum\u00e9 "final" \u65e5\u672c \u00f1.pdf', "Inline", 'inline; filename="R\u00e9sum\u00e9 final \u65e5\u672c \u00f1.pdf"'],
      ['R\u00e9sum\u00e9 "final" \u65e5\u672c \u00f1.pdf', "Attachment", 'attachment; filename="R\u00e9sum\u00e9 final \u65e5\u672c \u00f1.pdf"'],
      ["Lease 2027.pdf", "Inline", 'inline; filename="Lease 2027.pdf"'],
    ];
    for (const [name, kind, expected] of cases) {
      const response = pdfResponse(new Uint8Array([37, 80, 68, 70]), name, kind);
      expect(response.status).toBe(200);
      const sent = await dispositionBytes(() => pdfResponse(new Uint8Array([37, 80, 68, 70]), name, kind));
      expect(sent.equals(Buffer.from(expected, "utf8"))).toBe(true);
    }
  });
});
