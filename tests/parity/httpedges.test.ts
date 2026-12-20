import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkHttpEdges, errorCodeOf, fill, type EdgeGolden } from "./lib/httpedges.ts";

const b64 = (s: string) => Buffer.from(s).toString("base64");

// A small golden in the real file's shape.
const GOLDEN: EdgeGolden = {
  source: "test",
  accepted: { nul: "a v0.2.5 bug" },
  web_files: { "ten.txt": "0123456789" },
  cases: [
    { id: "ops", row: "A10", method: "POST", path: "/api/v1/docs/pages/{page}/ops", headers: { "content-type": "application/json" }, body_b64: b64('{"ops":[{"op":"append"}'), compare_headers: [], answer: { status: 422, code: "invalid_body", headers: {} } },
    { id: "range", row: "A22", method: "GET", path: "/ten.txt", headers: { range: "bytes=-11" }, compare_headers: ["content-range"], web: true, answer: { status: 416, code: "", headers: { "content-range": "bytes */10" } } },
    { id: "nul", row: "A21", method: "HEAD", path: "/a%00b", headers: {}, compare_headers: [], web: true, answer: { status: 500, code: "", headers: {} } },
  ],
};

// v0.2.5's answers, or the v0.3.0-before-the-fix ones when `old` is set.
function fake(old: boolean) {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const body = await req.text();
      if (url.pathname === "/api/v1/docs/spaces") return Response.json({ id: "s" }, { status: 201 });
      if (url.pathname === "/api/v1/docs/pages") return Response.json({ id: "p1" }, { status: 201 });
      if (url.pathname === "/api/me") return Response.json({ id: "me1" });
      if (url.pathname === "/api/v1/docs/pages/p1/ops" && body === '{"ops":[{"op":"append"}') {
        return Response.json({ error: { code: old ? "invalid_json" : "invalid_body" } }, { status: old ? 400 : 422 });
      }
      if (url.pathname === "/ten.txt") {
        return old
          ? new Response("0123456789", { status: 206, headers: { "content-range": "bytes 0-9/10" } })
          : new Response("", { status: 416, headers: { "content-range": "bytes */10" } });
      }
      if (url.pathname === "/a%00b") return new Response(null, { status: old ? 200 : 500 });
      return new Response("", { status: 599 });
    },
  });
}

describe("http edges (golden/http-edges.json)", () => {
  let v025: ReturnType<typeof fake>;
  let older: ReturnType<typeof fake>;
  const dirs: string[] = [];
  beforeAll(() => {
    v025 = fake(false);
    older = fake(true);
  });
  afterAll(() => {
    v025.stop(true);
    older.stop(true);
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const opts = { insecure: false, timeoutSeconds: 10 };

  test("v0.2.5's answers match; web cases need --web-dir, which gets the golden's files", async () => {
    const skipped = await checkHttpEdges(GOLDEN, `http://127.0.0.1:${v025.port}`, opts, undefined, "g");
    expect([skipped.findings, skipped.stats.cases]).toEqual([[], "3 golden / 1 matching / 0 accepted differences / 2 skipped"]);
    const web = mkdtempSync(join(tmpdir(), "omz-edges-"));
    dirs.push(web);
    const s = await checkHttpEdges(GOLDEN, `http://127.0.0.1:${v025.port}`, opts, web, "g");
    expect([s.findings, s.stats.cases]).toEqual([[], "3 golden / 3 matching / 0 accepted differences / 0 skipped"]);
    expect(readFileSync(join(web, "ten.txt"), "utf8")).toBe("0123456789");
  });

  test("a changed status, code or header is BEHAVIOUR; an accepted difference is a note", async () => {
    const web = mkdtempSync(join(tmpdir(), "omz-edges-"));
    dirs.push(web);
    const s = await checkHttpEdges(GOLDEN, `http://127.0.0.1:${older.port}`, opts, web, "g");
    expect(s.findings.map((f) => `${f.group[0]} | ${f.message}`)).toEqual([
      "A10 ops: POST /api/v1/docs/pages/{page}/ops | status 422 → 400; error code invalid_body → invalid_json",
      "A22 range: GET /ten.txt | status 416 → 206; content-range bytes */10 → bytes 0-9/10",
    ]);
    expect(s.notes.join("\n")).toContain("A21 nul: HEAD /a%00b: accepted difference (a v0.2.5 bug): status 500 → 200");
  });

  test("helpers", () => {
    expect(errorCodeOf('{"error":{"code":"x"}}')).toBe("x");
    expect(errorCodeOf("<html>")).toBe("");
    expect(fill("/a/{page}/b/{me}", { page: "1", me: "2" })).toBe("/a/1/b/2");
  });

  test("the real golden, once recorded, names every audit row", () => {
    const file = join(import.meta.dir, "golden", "http-edges.json");
    if (!existsSync(file)) return;
    const golden = JSON.parse(readFileSync(file, "utf8")) as EdgeGolden;
    const rows = new Set(golden.cases.map((c) => c.row.split(" ")[0]));
    for (const row of ["A1", "A2", "A3", "A4", "A10", "A12", "A13", "A19", "A21", "A22", "A23"]) expect(rows.has(row)).toBe(true);
    expect(golden.accepted["web-nul-HEAD"]).toContain("A21");
  });
});
