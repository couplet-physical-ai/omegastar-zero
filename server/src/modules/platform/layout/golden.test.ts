// The shared layout golden (contract/ui/layout-golden.json), which the app's resolver runs too
// (app/src/platform/layout.golden.test.ts).
// Each case goes through the real `platform.layout.inputs` and `platform.layout.resolved` handlers.
// Only the database is faked: it answers each query with the case's rows,
// already filtered and ordered as the query's WHERE and ORDER BY would.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { Hono } from "hono";

import { Actor, type AppState, type Executor, type OmzEnv } from "../../../core/index.ts";
import { getInputs, getResolved } from "./http.ts";

// Test JSON is indexed freely.
type Json = any;

interface Golden {
  base: Json;
  cases: Case[];
}

interface Case {
  name: string;
  actor: { email: string; roles: string[]; groups: string[] };
  overlays: { slug: string; scope: string; audience?: Json; locked?: boolean; ops: Json[] }[];
  plugins: { id: string; audience?: Json; requires?: string[]; contributes: Json }[];
  selected: { overlays: string[]; plugins: string[] };
  resolved: Json;
}

const GOLDEN: Golden = JSON.parse(
  readFileSync(new URL("../../../../../contract/ui/layout-golden.json", import.meta.url), "utf8"),
);

const PERSON = "0190f0e0-0000-7000-8000-000000000001";

/** An overlay as `SELECT … FROM omz.platform_layout_overlays` hands it over. */
function overlayRow(o: Case["overlays"][number], i: number): Record<string, unknown> {
  return {
    slug: o.slug,
    name: o.slug,
    scope: o.scope,
    audience: o.audience ?? {},
    priority: i,
    enabled: true,
    locked: o.locked ?? false,
    ops: o.ops,
    revision: 1,
    updated_at: "2026-12-19 10:00:00+00",
  };
}

/** A plugin and its current version as the plugins' layout query hands them over. */
function pluginRow(p: Case["plugins"][number]): Record<string, unknown> {
  return {
    id: p.id,
    audience: p.audience ?? {},
    version: "1.0.0",
    digest: "0".repeat(64),
    url: null,
    manifest: { contributes: p.contributes, requires: p.requires ?? [] },
  };
}

/** A database that answers the layout handlers' queries with the case's rows. */
function database(base: Json, c: Case): Executor {
  const unsafe = (text: string): Promise<Record<string, unknown>[]> => {
    if (text.includes("FROM omz.platform_layout_base")) return Promise.resolve([{ layout: base, revision: 1 }]);
    if (text.includes("FROM omz.platform_plugins")) return Promise.resolve(c.plugins.map(pluginRow));
    const rows = c.overlays.map(overlayRow);
    if (text.includes("WHERE person_id = $1")) return Promise.resolve(rows.filter((o) => o.scope === "person"));
    if (text.includes("FROM omz.platform_layout_overlays")) {
      return Promise.resolve(rows.filter((o) => o.scope !== "person"));
    }
    throw new Error(`unexpected query: ${text}`);
  };
  return { unsafe } as unknown as Executor;
}

async function get(c: Case, path: string): Promise<Json> {
  const conn = database(GOLDEN.base, c);
  const state = {
    db: () => ({ pool: () => conn }),
    membership: () => Promise.resolve({ email: c.actor.email, groups: c.actor.groups }),
  } as unknown as AppState;
  const actor = Actor.user({ id: PERSON, email: c.actor.email, roles: c.actor.roles });
  const app = new Hono<OmzEnv>();
  app.use(async (ctx, next) => {
    ctx.set("actor", actor);
    await next();
  });
  app.onError((error) => {
    throw error;
  });
  app.get("/inputs", (ctx) => getInputs(ctx, state));
  app.get("/resolved", (ctx) => getResolved(ctx, state));
  const response = await app.request(path);
  expect(response.status).toBe(200);
  return response.json();
}

describe("layout golden", () => {
  test("has cases", () => {
    expect(GOLDEN.cases.length).toBeGreaterThan(0);
  });

  for (const c of GOLDEN.cases) {
    test(c.name, async () => {
      const inputs = await get(c, "/inputs");
      const overlays = (inputs.overlays as { slug: string }[]).map((o) => o.slug);
      const plugins = (inputs.plugins as { id: string }[]).map((p) => p.id);
      expect({ overlays, plugins }).toEqual(c.selected);
      const resolved = await get(c, "/resolved");
      const { global, spaces, pages, warnings } = resolved;
      expect({ global, spaces, pages, warnings }).toEqual(c.resolved);
    });
  }
});
