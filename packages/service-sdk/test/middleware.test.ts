import { afterEach, describe, expect, test } from "bun:test";
import express from "express";
import { Hono } from "hono";

import { type Actor, configure, type OmzVariables, omzExpress, omzHono } from "../src/index";
import { createTestIssuer } from "../src/testing";

afterEach(() => configure({}));

describe("omzHono", () => {
  const issuer = createTestIssuer("hello");
  const app = new Hono<{ Variables: OmzVariables }>();
  const verify = issuer.options;
  app.get("/api/v1/hello/me", omzHono({ verify }), (c) => c.json(c.get("actor")));
  app.post("/api/v1/hello/greet", omzHono({ require: ["hello:greet"], verify }), (c) => c.json({ ok: true }));
  app.get("/api/v1/hello/public", omzHono({ optional: true, verify }), (c) => c.json({ actor: c.get("actor")?.email ?? null }));

  test("signed callers get through with their actor", async () => {
    const response = await app.request("/api/v1/hello/me", { headers: issuer.headers({ name: "Mara" }) });
    expect(response.status).toBe(200);
    expect(((await response.json()) as Actor).name).toBe("Mara");
  });

  test("anonymous callers get 401 and callers without the permission 403", async () => {
    const anonymous = await app.request("/api/v1/hello/me");
    expect([anonymous.status, ((await anonymous.json()) as { error: { code: string } }).error.code]).toEqual([401, "unauthorized"]);
    const reader = await app.request("/api/v1/hello/greet", { method: "POST", headers: issuer.headers() });
    expect(reader.status).toBe(403);
    const greeter = await app.request("/api/v1/hello/greet", { method: "POST", headers: issuer.headers({ permissions: ["hello:greet"] }) });
    expect(greeter.status).toBe(200);
  });

  test("optional routes let anonymous callers through", async () => {
    expect(await (await app.request("/api/v1/hello/public")).json()).toEqual({ actor: null });
    expect(await (await app.request("/api/v1/hello/public", { headers: issuer.headers() })).json()).toEqual({ actor: "ada@example.com" });
  });

  test("an optional route still checks the permissions of a signed caller", async () => {
    const guarded = new Hono<{ Variables: OmzVariables }>();
    guarded.get("/x", omzHono({ optional: true, require: "hello:write", verify }), (c) => c.text("ok"));
    expect((await guarded.request("/x")).status).toBe(200);
    expect((await guarded.request("/x", { headers: issuer.headers() })).status).toBe(403);
  });
});

describe("omzExpress", () => {
  const issuer = createTestIssuer("hello");

  async function serve(app: express.Express, run: (base: string) => Promise<void>) {
    const server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      await run(`http://127.0.0.1:${port}`);
    } finally {
      server.close();
    }
  }

  test("sets the actor on the request and locals, and refuses like the server", async () => {
    issuer.install();
    const app = express();
    app.get("/me", omzExpress(), (req, res) => {
      res.json({ request: (req as express.Request & { omzActor?: Actor }).omzActor?.email, locals: (res.locals.actor as Actor).name });
    });
    app.get("/greet", omzExpress({ require: "hello:greet" }), (_req, res) => {
      res.json({ ok: true });
    });
    app.get("/public", omzExpress({ optional: true }), (req, res) => {
      res.json({ actor: (req as express.Request & { omzActor?: Actor | null }).omzActor ?? null });
    });
    await serve(app, async (base) => {
      const me = await fetch(`${base}/me`, { headers: issuer.headers({ name: "Mara" }) });
      expect(await me.json()).toEqual({ request: "ada@example.com", locals: "Mara" });
      const anonymous = await fetch(`${base}/me`);
      expect(anonymous.status).toBe(401);
      expect(((await anonymous.json()) as { error: { code: string } }).error.code).toBe("unauthorized");
      expect((await fetch(`${base}/greet`, { headers: issuer.headers() })).status).toBe(403);
      expect((await fetch(`${base}/greet`, { headers: issuer.headers({ permissions: ["hello:admin"] }) })).status).toBe(200);
      expect(await (await fetch(`${base}/public`)).json()).toEqual({ actor: null });
    });
  });

  test("an unreachable key set refuses the call instead of failing it", async () => {
    const down = (() => Promise.reject(new Error("down"))) as unknown as typeof fetch;
    const handler = omzExpress({ verify: { jwksUrl: "http://omz/jwks", fetch: down } });
    const answers: Array<[number, unknown]> = [];
    let status = 0;
    const res = {
      status: (code: number) => {
        status = code;
        return res;
      },
      json: (body: unknown) => answers.push([status, body]),
    };
    const req: { headers: Record<string, string>; omzActor?: Actor | null } = { headers: issuer.headers() };
    let passed = false;
    handler(req, res, () => {
      passed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(passed).toBe(false);
    expect(answers).toHaveLength(1);
    expect(answers[0]?.[0]).toBe(401);
    expect("omzActor" in req).toBe(false);
  });
});
