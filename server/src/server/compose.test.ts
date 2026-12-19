import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import type { OmzEnv } from "../core/index.ts";
import { compose, routeTree } from "./compose.ts";

function erp(): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.use("/api/v1/erp/*", async (c, next) => {
    await next();
    c.res.headers.set("x-erp-layer", "1");
  });
  app.get("/api/v1/erp/items", (c) => c.text("items"));
  return app;
}

function proxy(): Hono<OmzEnv> {
  return new Hono<OmzEnv>().all("/api/*", (c) => c.text("proxy", 404));
}

describe("compose", () => {
  test("a layer over a subtree (use(\"/prefix/*\")) is no route: other paths fall through as in axum", async () => {
    const app = compose(
      routeTree([
        { app: erp(), gate: undefined },
        { app: proxy(), gate: undefined },
      ]),
      () => new Response("fallback", { status: 404 }),
      [],
    );
    const items = await app.request("/api/v1/erp/items");
    expect([items.status, await items.text(), items.headers.get("x-erp-layer")]).toEqual([200, "items", "1"]);
    const unknown = await app.request("/api/v1/erp/unknown");
    expect([unknown.status, await unknown.text()]).toEqual([404, "proxy"]);
    const wrong = await app.request("/api/v1/erp/items", { method: "POST" });
    expect([wrong.status, wrong.headers.get("allow")]).toEqual([405, "GET,HEAD"]);
  });
});
