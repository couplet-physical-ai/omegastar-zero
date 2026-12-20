//! A Keycloak realm `r` in memory: realm roles and their composites.
//! Tests see with it what config API permissions do to roles and grants when no real Keycloak is configured.
//! It answers only the calls identity makes for roles: the service token, role list, create, read and delete,
//! and composite list, add and remove.

import { type Context, Hono } from "hono";

import { type AppState, newId, settings } from "../../../core/index.ts";
import { kc } from "../../identity/index.ts";

interface Role {
  id: string;
  name: string;
  description: string;
  composites: Set<string>;
}

export interface FakeRealm {
  /** The Keycloak base URL to put in the config, such as `http://127.0.0.1:<port>/kc`. */
  url: string;
  /** The realm roles, sorted. */
  roles(): string[];
  /** The roles `role` holds directly, sorted; empty for a role that does not exist. */
  composites(role: string): string[];
  /** How many admin calls (role and composite reads and writes) the realm has answered so far. */
  calls(): number;
  /** While `down` is true every admin call answers 503, as a Keycloak that cannot serve it. */
  down(down: boolean): void;
  /** Points `state` at the realm: its name and the service client's secret. */
  use(state: AppState): Promise<void>;
  stop(): void;
}

const REALM = "r";

/** The role names of a composites body: `[{"id": …, "name": …}]`. */
async function named(c: Context): Promise<string[]> {
  const reps = (await c.req.json()) as { name?: unknown }[];
  return reps.flatMap((rep) => (typeof rep.name === "string" ? [rep.name] : []));
}

/** A realm with the built-in `admin`, `member` and `guest` roles and nothing else. */
export function fakeRealm(): FakeRealm {
  const roles = new Map<string, Role>();
  const add = (name: string, description: string): void => {
    roles.set(name, { id: newId(), name, description, composites: new Set() });
  };
  for (const name of ["admin", "member", "guest"]) add(name, "");
  const brief = (role: Role): Record<string, unknown> => ({ id: role.id, name: role.name, description: role.description });
  const app = new Hono().basePath("/kc");
  app.post(`/realms/${REALM}/protocol/openid-connect/token`, (c) => c.json({ access_token: "t", expires_in: 300 }));
  let calls = 0;
  let down = false;
  app.use("/admin/*", async (c, next) => {
    calls += 1;
    if (down) return c.json({ error: "unavailable" }, 503);
    return next();
  });
  const admin = `/admin/realms/${REALM}/roles`;
  app.get(admin, (c) => c.json([...roles.values()].map(brief)));
  app.post(admin, async (c) => {
    const rep = (await c.req.json()) as { name: string; description?: string };
    if (roles.has(rep.name)) return c.json({ errorMessage: "Role already exists" }, 409);
    add(rep.name, rep.description ?? "");
    return c.body(null, 201);
  });
  app.get(`${admin}/:name`, (c) => {
    const role = roles.get(c.req.param("name"));
    return role === undefined ? c.json({ error: "Could not find role" }, 404) : c.json(brief(role));
  });
  app.delete(`${admin}/:name`, (c) => {
    const name = c.req.param("name");
    if (!roles.delete(name)) return c.json({ error: "Could not find role" }, 404);
    for (const role of roles.values()) role.composites.delete(name);
    return c.body(null, 204);
  });
  app.get(`${admin}/:name/composites`, (c) => {
    const role = roles.get(c.req.param("name"));
    if (role === undefined) return c.json({ error: "Could not find role" }, 404);
    return c.json([...role.composites].flatMap((name) => {
      const held = roles.get(name);
      return held === undefined ? [] : [brief(held)];
    }));
  });
  app.post(`${admin}/:name/composites`, async (c) => {
    const role = roles.get(c.req.param("name"));
    if (role === undefined) return c.json({ error: "Could not find role" }, 404);
    for (const name of await named(c)) if (roles.has(name)) role.composites.add(name);
    return c.body(null, 204);
  });
  app.delete(`${admin}/:name/composites`, async (c) => {
    const role = roles.get(c.req.param("name"));
    if (role === undefined) return c.json({ error: "Could not find role" }, 404);
    for (const name of await named(c)) role.composites.delete(name);
    return c.body(null, 204);
  });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => app.fetch(request) });
  server.unref();
  return {
    url: `http://127.0.0.1:${server.port}/kc`,
    roles: () => [...roles.keys()].toSorted(),
    composites: (role) => [...(roles.get(role)?.composites ?? [])].toSorted(),
    calls: () => calls,
    down: (value) => {
      down = value;
    },
    use: async (state) => {
      await settings.set(state.db().pool(), kc.REALM_SETTING, REALM);
      await settings.set(state.db().pool(), kc.SECRET_SETTING, "s");
    },
    stop: () => {
      void server.stop(true);
    },
  };
}
