import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { checkDocsBodies, errorCode, fillRoute, parseDocsBodies, UNKNOWN_ID, type DocsBodiesGolden } from "./lib/docsbodies.ts";

const golden = parseDocsBodies(readFileSync(join(import.meta.dir, "golden", "docs-bodies.json"), "utf8"));
const IDS = { space: "", page: "0193f1d2-0000-7000-8000-00000000000a", comment: "0193f1d2-0000-7000-8000-00000000000c" };

// A server that answers every golden case as v0.2.5 did, except the routes and bodies named in `wrong`.
function fake(wrong: Set<string>) {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const body = await req.text();
      if (req.method === "POST" && url.pathname === "/api/v1/docs/spaces" && body.startsWith('{"key":"PB')) {
        IDS.space = (JSON.parse(body) as { key: string }).key;
        return Response.json({ id: "s" }, { status: 201 });
      }
      if (req.method === "POST" && url.pathname === "/api/v1/docs/pages" && body.includes('"title":"Probe page"')) return Response.json({ id: IDS.page }, { status: 201 });
      if (req.method === "POST" && url.pathname === `/api/v1/docs/pages/${IDS.page}/comments` && body === '{"body":"c"}') {
        return Response.json({ id: IDS.comment }, { status: 201 });
      }
      for (const c of golden.cases) {
        const { method, path } = fillRoute(c.route, { ...IDS, unknown: UNKNOWN_ID, template: "0193f1d2-7c4e-7a1b-9f00-1234567890ab" });
        if (method !== req.method || path !== url.pathname || body !== c.body) continue;
        const key = `${c.route} ${c.body}`;
        const status = wrong.has(key) ? (c.status === 422 ? 400 : 422) : c.status;
        return status < 300 ? Response.json({}, { status }) : Response.json({ error: { code: wrong.has(`code ${key}`) ? "other" : c.code, message: "m" } }, { status });
      }
      return new Response("no such case", { status: 599 });
    },
  });
}

describe("docs bodies (golden/docs-bodies.json)", () => {
  let good: ReturnType<typeof fake>;
  let bad: ReturnType<typeof fake>;
  const tru = 'PUT /api/v1/docs/pages/{page}/content {"overwrite":1,"content": tru}';
  beforeAll(() => {
    good = fake(new Set());
    bad = fake(new Set([tru, 'code POST /api/v1/docs/pages/{page}/ops {"ops":{}}']));
  });
  afterAll(() => {
    good.stop(true);
    bad.stop(true);
  });

  test("the golden: 24 routes x 34 bodies, and v0.2.5 answered 422 invalid_body to a malformed and mistyped content body", () => {
    expect([golden.routes.length, golden.bodies.length, golden.cases.length]).toEqual([24, 34, 816]);
    const c = golden.cases.find((x) => `${x.route} ${x.body}` === tru);
    expect(c).toMatchObject({ status: 422, code: "invalid_body" });
  });

  test("a server that answers as v0.2.5 matches; a changed status or code is BEHAVIOUR", async () => {
    const ok = await checkDocsBodies(golden, `http://127.0.0.1:${good.port}`, { insecure: false, timeoutSeconds: 10 }, "golden");
    expect(ok.failure).toBeUndefined();
    expect(ok.findings).toEqual([]);
    const s = await checkDocsBodies(golden, `http://127.0.0.1:${bad.port}/`, { insecure: false, timeoutSeconds: 10 }, "golden");
    expect(s.findings.map((f) => `${f.severity} ${f.field} ${f.golden} ${f.actual}`).toSorted()).toEqual(["error error code invalid_body other", "error status 422 400"]);
  }, 60_000);

  test("helpers", () => {
    expect(errorCode('{"error":{"code":"invalid_body"}}')).toBe("invalid_body");
    expect(errorCode("")).toBe("");
    expect(fillRoute("PUT /a/{page}/b", { page: "1" })).toEqual({ method: "PUT", path: "/a/1/b" });
  });

  test("an unreachable server is a check that could not run", async () => {
    const s = await checkDocsBodies(golden as DocsBodiesGolden, "http://127.0.0.1:1", { insecure: false, timeoutSeconds: 2 }, "golden");
    expect(s.failure).toContain("cannot make the probe's space");
  });
});
