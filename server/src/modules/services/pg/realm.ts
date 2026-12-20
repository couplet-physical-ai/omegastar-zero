//! A Keycloak realm `r` in memory for the services tests.
//! It keeps realm roles with their composites, and users with the realm roles granted to them, so a test sees what
//! an install or a removal does to grants. Like `platform/pg/realm.ts`, plus the user calls of an install.
//! Deleting a role takes it out of every composite and every grant, as Keycloak does.

import { type Context, Hono } from "hono";

import { newId } from "../../../core/index.ts";
import { listen } from "./harness.ts";

interface Role {
  id: string;
  name: string;
  description: string;
  composites: Set<string>;
}

interface User {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  enabled: boolean;
  attributes: Record<string, string[]>;
  roles: Set<string>;
}

export interface ServicesRealm {
  /** The Keycloak base URL to put in the config, `http://127.0.0.1:<port>/kc`. */
  url: string;
  /** The realm roles, sorted. */
  roles(): string[];
  /** The roles `role` holds directly, sorted; empty for a role that does not exist. */
  composites(role: string): string[];
  /** The realm roles granted to `user` directly, sorted. */
  granted(user: string): string[];
  /** The emails of the users, sorted. */
  users(): string[];
  /** Creates `role` when it does not exist and makes it hold `held` too, as a custom role of Access does. */
  holds(role: string, held: string[]): void;
  /** Grants `user` the realm roles `roles`, as Access does for a person. */
  grant(user: string, roles: string[]): void;
}

/** The role names of a body of role representations: `[{"id": …, "name": …}]`. */
async function named(c: Context): Promise<string[]> {
  const reps = (await c.req.json()) as { name?: unknown }[];
  return reps.flatMap((rep) => (typeof rep.name === "string" ? [rep.name] : []));
}

/** A realm with the built-in roles `admin`, `member`, `guest` and `extra`, and no users. */
export function servicesRealm(extra: readonly string[] = []): ServicesRealm {
  const roles = new Map<string, Role>();
  const users = new Map<string, User>();
  const add = (name: string, description: string): void => {
    roles.set(name, { id: newId(), name, description, composites: new Set() });
  };
  for (const name of ["admin", "member", "guest", ...extra]) add(name, "");
  const brief = (role: Role): Record<string, unknown> => ({
    id: role.id,
    name: role.name,
    description: role.description,
  });
  const briefs = (names: Iterable<string>): Record<string, unknown>[] =>
    [...names].flatMap((name) => {
      const role = roles.get(name);
      return role === undefined ? [] : [brief(role)];
    });
  const userRep = (user: User): Record<string, unknown> => {
    const { roles: _granted, ...rep } = user;
    return { ...rep, username: user.email };
  };
  const app = new Hono().basePath("/kc");
  app.post("/realms/r/protocol/openid-connect/token", (c) => c.json({ access_token: "t", expires_in: 300 }));
  const admin = "/admin/realms/r";
  app.get(`${admin}/roles`, (c) => c.json([...roles.values()].map(brief)));
  app.post(`${admin}/roles`, async (c) => {
    const rep = (await c.req.json()) as { name: string; description?: string };
    if (roles.has(rep.name)) return c.json({ errorMessage: "Role already exists" }, 409);
    add(rep.name, rep.description ?? "");
    return c.body(null, 201);
  });
  app.get(`${admin}/roles/:name`, (c) => {
    const role = roles.get(c.req.param("name"));
    return role === undefined ? c.json({ error: "Could not find role" }, 404) : c.json(brief(role));
  });
  app.delete(`${admin}/roles/:name`, (c) => {
    const name = c.req.param("name");
    if (!roles.delete(name)) return c.json({ error: "Could not find role" }, 404);
    for (const role of roles.values()) role.composites.delete(name);
    for (const user of users.values()) user.roles.delete(name);
    return c.body(null, 204);
  });
  app.get(`${admin}/roles/:name/composites`, (c) => {
    const role = roles.get(c.req.param("name"));
    return role === undefined ? c.json({ error: "Could not find role" }, 404) : c.json(briefs(role.composites));
  });
  app.on(["POST", "DELETE"], `${admin}/roles/:name/composites`, async (c) => {
    const role = roles.get(c.req.param("name"));
    if (role === undefined) return c.json({ error: "Could not find role" }, 404);
    for (const name of await named(c)) {
      if (c.req.method === "DELETE") role.composites.delete(name);
      else if (roles.has(name)) role.composites.add(name);
    }
    return c.body(null, 204);
  });
  app.post(`${admin}/users`, async (c) => {
    const rep = (await c.req.json()) as Partial<User>;
    const id = newId();
    users.set(id, {
      id,
      email: rep.email ?? "",
      firstName: rep.firstName ?? "",
      lastName: rep.lastName ?? "",
      enabled: rep.enabled ?? false,
      attributes: rep.attributes ?? {},
      roles: new Set(),
    });
    const location = `${new URL(c.req.url).origin}/kc${admin}/users/${id}`;
    return new Response(null, { status: 201, headers: { location } });
  });
  app.get(`${admin}/users`, (c) => {
    const search = (c.req.query("search") ?? "").toLowerCase();
    return c.json([...users.values()].filter((user) => user.email.toLowerCase().includes(search)).map(userRep));
  });
  const user = (c: Context): User | undefined => users.get(c.req.param("id") ?? "");
  app.get(`${admin}/users/:id`, (c) => {
    const found = user(c);
    return found === undefined ? c.json({ error: "User not found" }, 404) : c.json(userRep(found));
  });
  app.put(`${admin}/users/:id`, async (c) => {
    const found = user(c);
    if (found === undefined) return c.json({ error: "User not found" }, 404);
    const rep = (await c.req.json()) as Partial<User>;
    found.enabled = rep.enabled ?? found.enabled;
    return c.body(null, 204);
  });
  app.delete(`${admin}/users/:id`, (c) => {
    const id = c.req.param("id");
    return users.delete(id) ? c.body(null, 204) : c.json({ error: "User not found" }, 404);
  });
  app.get(`${admin}/users/:id/groups`, (c) =>
    user(c) === undefined ? c.json({ error: "User not found" }, 404) : c.json([]),
  );
  app.get(`${admin}/users/:id/role-mappings/realm`, (c) => c.json(briefs(user(c)?.roles ?? [])));
  app.get(`${admin}/users/:id/role-mappings/realm/composite`, (c) => {
    const held = new Set<string>();
    const walk = (name: string): void => {
      if (held.has(name)) return;
      held.add(name);
      for (const child of roles.get(name)?.composites ?? []) walk(child);
    };
    for (const name of user(c)?.roles ?? []) walk(name);
    return c.json(briefs(held));
  });
  app.on(["POST", "DELETE"], `${admin}/users/:id/role-mappings/realm`, async (c) => {
    const found = user(c);
    if (found === undefined) return c.json({ error: "User not found" }, 404);
    for (const name of await named(c)) {
      if (c.req.method === "DELETE") found.roles.delete(name);
      else if (roles.has(name)) found.roles.add(name);
    }
    return c.body(null, 204);
  });
  const url = `http://127.0.0.1:${listen(app)}/kc`;
  return {
    url,
    roles: () => [...roles.keys()].toSorted(),
    composites: (role) => [...(roles.get(role)?.composites ?? [])].toSorted(),
    granted: (id) => [...(users.get(id)?.roles ?? [])].toSorted(),
    users: () => [...users.values()].map((found) => found.email).toSorted(),
    holds: (role, held) => {
      if (!roles.has(role)) add(role, "");
      for (const name of held) if (roles.has(name)) roles.get(role)?.composites.add(name);
    },
    grant: (id, names) => {
      const found = users.get(id) ?? {
        id,
        email: `${id}@example.com`,
        firstName: "Ada",
        lastName: "Example",
        enabled: true,
        attributes: {},
        roles: new Set<string>(),
      };
      users.set(id, found);
      for (const name of names) if (roles.has(name)) found.roles.add(name);
    },
  };
}
