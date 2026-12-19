//! How the server composes routers as axum 0.8 did: paths matched as matchit 0.8 matched them, whatever order the
//! routes came in (a static segment beats a parameter, which beats a catch-all, with backtracking); a path that
//! matches a route but not its method answers 405 with axum's `Allow` header, even when a less specific route has
//! that method. Each matched path runs only its own handlers (and its owner's layers), in a copy of its owner's
//! Hono router, so a module's middleware never runs for another module's paths. Used by the server's router and
//! by `moduleApp` in core's test helpers, so module tests run on production routing.

import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";

import { type Actor, errorResponse, type OmzEnv, Rejection } from "../core/index.ts";
import { uriPath } from "./rejections.ts";

/// The TCP peer of a request, as the listener passes it in the fetch environment.
export type Peer = { address: string; port: number };

export type Fallback = (c: Context<OmzEnv>) => Response | Promise<Response>;

/// The peer the listener passes as `env.peer` (an in-process call has none).
export const takePeer: MiddlewareHandler<OmzEnv> = async (c, next) => {
  const env = c.env as { peer?: Peer } | undefined;
  c.set("peer", env?.peer ?? c.get("peer"));
  await next();
};

/// An error a handler threw: an extractor rejection in plain text, as axum answered it (the JSON rejections
/// layer rewrites it under `/api/`), anything else as `errorResponse` renders it.
export function renderError(error: unknown, c: Context): Response {
  return error instanceof Rejection
    ? error.toPlainResponse()
    : errorResponse(error, uriPath(c.req.url), c.req.raw.signal);
}

// ---------------------------------------------------------------------------------------------
// The composed app.

/// The routes of `root` behind `layers` (outermost first); paths no route matches go to `fallback`.
export function compose(root: Node, fallback: Fallback, layers: MiddlewareHandler<OmzEnv>[]): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.onError(renderError);
  for (const layer of layers) app.use("*", layer);
  app.all("*", async (c) => {
    const route = root.find(uriPath(c.req.url).slice(1).split("/"), 0);
    return route === undefined ? fallback(c) : answer(route, c, fallback);
  });
  return app;
}

/// One path of the composed router and what answers it, as one axum `MethodRouter`.
export interface Route {
  /// The methods the owner registered for the path, in order.
  methods: string[];
  /// Whether the owner answers every other method too (Hono's `all`).
  any: boolean;
  /// The `Allow` header of a 405.
  allow: string;
  /// The module's enabled check (axum's `route_layer`), before the method is looked at.
  gate: MiddlewareHandler<OmzEnv> | undefined;
  /// Hands the request to the owner's router; `null` when no handler of the owner took it.
  forward: (c: Context<OmzEnv>) => Promise<Response | null>;
}

async function answer(route: Route, c: Context<OmzEnv>, fallback: Fallback): Promise<Response> {
  if (route.gate === undefined) return dispatch(route, c, fallback);
  let answered: Response | undefined;
  const blocked = await route.gate(c, async () => {
    answered = await dispatch(route, c, fallback);
  });
  return blocked instanceof Response ? blocked : (answered ?? fallback(c));
}

/// axum's `MethodRouter`: the method's handler (`GET`'s for `HEAD`), then `any`, else 405 with `Allow`.
async function dispatch(route: Route, c: Context<OmzEnv>, fallback: Fallback): Promise<Response> {
  const method = c.req.method;
  const explicit = route.methods.includes(method) || (method === "HEAD" && route.methods.includes("GET"));
  if (!explicit && !route.any) return notAllowed(route.allow);
  const response = await route.forward(c);
  if (response !== null) return response;
  return explicit || route.methods.length === 0 ? fallback(c) : notAllowed(route.allow);
}

function notAllowed(allow: string): Response {
  return new Response(null, { status: 405, headers: { allow } });
}

/// `Allow` as axum's `MethodRouter` builds it: methods in the order they were added, `GET` with `HEAD`.
function allowHeader(methods: string[]): string {
  let allow = "";
  const append = (method: string): void => {
    if (allow === "") allow = method;
    else if (!allow.includes(method)) allow = `${allow},${method}`;
  };
  for (const method of methods) {
    append(method);
    if (method === "GET") append("HEAD");
  }
  return allow;
}

// ---------------------------------------------------------------------------------------------
// Owners: the core routes, each module, the service proxy and MCP, each with its own Hono router.

export interface Owner {
  app: Hono<OmzEnv>;
  gate: MiddlewareHandler<OmzEnv> | undefined;
}

/// Marks the answer of an owner's router that found no handler; it never leaves the server.
const UNROUTED = "x-omz-unrouted";
const CARRIED = Symbol("omz.server.carried");

interface Carried {
  actor: Actor | undefined;
  peer: Peer | undefined;
}

/// The routes of `owner`, one per path. Each hands its requests to a copy of the owner's router without the
/// handlers of the owner's other paths, so the path matchit picked is the one that answers: Hono alone would run
/// every match, method and path together, in registration order. Of the other paths' entries only those that may
/// be layers stay: `use` (or `all`) entries that take `next`.
export function routesOf(owner: Owner): [Segment[], Route][] {
  const { groups, entryGroups } = groupsOf(owner.app);
  const entries = owner.app.routes;
  return groups.map((group, index) => {
    const sub = wrap(owner.app, (entry, handler) => {
      const belongs = entryGroups[entry] ?? [];
      if (belongs.length === 0 || belongs.includes(index)) return true;
      return entries[entry]?.method.toUpperCase() === "ALL" && arity(handler) >= 2;
    });
    const forward = async (c: Context<OmzEnv>): Promise<Response | null> => {
      const response = await sub.fetch(c.req.raw, carrier(c));
      return response.headers.has(UNROUTED) ? null : response;
    };
    const allow = allowHeader(group.methods);
    return [group.segments, { methods: group.methods, any: group.any, allow, gate: owner.gate, forward }];
  });
}

/// Where Hono keeps the handler a mounted router's error handling wraps.
const COMPOSED_HANDLER = "__COMPOSED_HANDLER";

/// The declared parameter count of a handler, through Hono's wrapping of mounted routers.
function arity(handler: unknown): number {
  let fn = handler as ((...args: unknown[]) => unknown) & Record<string, unknown>;
  while (typeof fn[COMPOSED_HANDLER] === "function") fn = fn[COMPOSED_HANDLER] as typeof fn;
  return fn.length;
}

/// Hono keeps a router's error handler private; a mounted router's own handler renders its errors.
function handling(target: Hono<OmzEnv>): { errorHandler: unknown } {
  return target as unknown as { errorHandler: unknown };
}

/// The entries of `app` that `keep` keeps, with the caller's actor and peer, our error rendering, and a marked
/// 404 when none of them answers.
function wrap(app: Hono<OmzEnv>, keep: (entry: number, handler: unknown) => boolean): Hono<OmzEnv> {
  const kept = new Hono<OmzEnv>();
  handling(kept).errorHandler = handling(app).errorHandler;
  for (const [index, entry] of app.routes.entries()) {
    if (keep(index, entry.handler)) kept.on(entry.method, entry.path, entry.handler as MiddlewareHandler<OmzEnv>);
  }
  const sub = new Hono<OmzEnv>();
  sub.onError(renderError);
  sub.use("*", async (c, next) => {
    const carried = (c.env as Record<symbol, Carried | undefined> | undefined)?.[CARRIED];
    if (carried !== undefined) {
      if (carried.actor !== undefined) c.set("actor", carried.actor);
      c.set("peer", carried.peer);
    }
    sizeTextAnswers(c);
    await next();
  });
  sub.route("/", kept);
  sub.notFound(() => new Response(null, { status: 404, headers: { [UNROUTED]: "1" } }));
  return sub;
}

/// The fetch environment for an owner's router: the listener's (its Bun server for WebSockets, an agent call
/// marker) plus the actor and peer of this request.
function carrier(c: Context<OmzEnv>): object {
  const base = c.env as object | undefined;
  const env = Object.create(typeof base === "object" && base !== null ? base : null) as Record<symbol, Carried>;
  env[CARRIED] = { actor: c.get("actor"), peer: c.get("peer") };
  return env;
}

interface Group {
  segments: Segment[];
  methods: string[];
  any: boolean;
}

/// The owner's paths and their methods, and the paths (by index) each Hono entry belongs to.
/// An entry for every path (`use("*")`) or for a subtree (`use("/prefix/*", layer)`) is a layer, not a route,
/// and belongs to none.
function groupsOf(app: Hono<OmzEnv>): { groups: Group[]; entryGroups: number[][] } {
  const byKey = new Map<string, number>();
  const groups: Group[] = [];
  const entryGroups: number[][] = [];
  for (const entry of app.routes) {
    const belongs: number[] = [];
    entryGroups.push(belongs);
    if (entry.path === "/*" || entry.path === "*") continue;
    // `use("/prefix/*", layer)`: a layer over a subtree (axum's `layer`/`route_layer`), not a route of its own.
    if (entry.method.toUpperCase() === "ALL" && entry.path.endsWith("*") && arity(entry.handler) >= 2) continue;
    for (const segments of patterns(entry.path)) {
      const key = JSON.stringify(segments.map((s) => (s.kind === "static" ? ["s", s.text] : [s.kind, s.re?.source])));
      let index = byKey.get(key);
      if (index === undefined) {
        index = groups.length;
        groups.push({ segments, methods: [], any: false });
        byKey.set(key, index);
      }
      const group = groups[index] as Group;
      if (!belongs.includes(index)) belongs.push(index);
      const method = entry.method.toUpperCase();
      if (method === "ALL") group.any = true;
      else if (!group.methods.includes(method)) group.methods.push(method);
    }
  }
  return { groups, entryGroups };
}

// ---------------------------------------------------------------------------------------------
// Path matching, as matchit 0.8.

export type Segment =
  | { kind: "static"; text: string }
  | { kind: "param"; re: RegExp | null }
  /// The rest of the path, at least one byte (axum's `{*rest}`).
  | { kind: "catch_all"; re: RegExp | null };

/// The segments of a Hono path: `:name` is a parameter, `:name{regex}` one with a pattern (a catch-all when it
/// can span segments at the end), a trailing `*` the rest of the path, and an optional `:name?` gives two paths.
function patterns(path: string): Segment[][] {
  let out: Segment[][] = [[]];
  const parts = path.replace(/^\//, "").split("/");
  for (const [i, part] of parts.entries()) {
    const last = i === parts.length - 1;
    const param = /^:([^{}?]+)(?:\{(.*)\})?(\?)?$/.exec(part);
    let segment: Segment;
    let optional = false;
    if (part === "*") {
      segment = last ? { kind: "catch_all", re: null } : { kind: "param", re: null };
    } else if (param !== null) {
      const re = param[2] === undefined ? null : new RegExp(`^(?:${param[2]})$`);
      segment = re !== null && last && re.test("a/b") ? { kind: "catch_all", re } : { kind: "param", re };
      optional = param[3] === "?";
    } else {
      segment = { kind: "static", text: part };
    }
    out = optional ? [...out.map((p) => [...p]), ...out.map((p) => [...p, segment])] : out.map((p) => [...p, segment]);
  }
  return out;
}

/// A node of the route tree: static children first, then parameters, then catch-alls.
export class Node {
  readonly statics = new Map<string, Node>();
  readonly params: { key: string; re: RegExp | null; node: Node }[] = [];
  readonly catchAlls: { key: string; re: RegExp | null; route: Route }[] = [];
  route: Route | undefined;

  /// Adds `route` at `segments` from `depth` on; a path that already has a route keeps the first.
  insert(segments: Segment[], route: Route, depth = 0): void {
    const segment = segments[depth];
    if (segment === undefined) {
      this.route ??= route;
      return;
    }
    if (segment.kind === "catch_all") {
      const key = segment.re?.source ?? "";
      if (!this.catchAlls.some((entry) => entry.key === key)) this.catchAlls.push({ key, re: segment.re, route });
      return;
    }
    let next: Node | undefined;
    if (segment.kind === "static") {
      next = this.statics.get(segment.text);
      if (next === undefined) {
        next = new Node();
        this.statics.set(segment.text, next);
      }
    } else {
      const key = segment.re?.source ?? "";
      next = this.params.find((entry) => entry.key === key)?.node;
      if (next === undefined) {
        next = new Node();
        this.params.push({ key, re: segment.re, node: next });
      }
    }
    next.insert(segments, route, depth + 1);
  }

  /// The route for the path `segments` from `depth` on. A parameter takes an empty segment only before
  /// another one, and a catch-all needs a non-empty rest, as in matchit.
  find(segments: string[], depth: number): Route | undefined {
    if (depth === segments.length) return this.route;
    const segment = segments[depth] as string;
    const exact = this.statics.get(segment)?.find(segments, depth + 1);
    if (exact !== undefined) return exact;
    if (segment !== "" || depth + 1 < segments.length) {
      for (const param of this.params) {
        if (param.re !== null && !param.re.test(segment)) continue;
        const found = param.node.find(segments, depth + 1);
        if (found !== undefined) return found;
      }
    }
    const rest = segments.slice(depth).join("/");
    if (rest === "") return undefined;
    return this.catchAlls.find((entry) => entry.re === null || entry.re.test(rest))?.route;
  }
}

/// A route tree of `owners`' routes: each path keeps the first owner that registered it.
export function routeTree(owners: Owner[]): Node {
  const root = new Node();
  for (const owner of owners) {
    for (const [segments, route] of routesOf(owner)) root.insert(segments, route);
  }
  return root;
}

function sized(response: Response, data: unknown): Response {
  if (response.headers.has("content-length")) return response;
  let size: number | undefined;
  if (typeof data === "string") size = Buffer.byteLength(data, "utf8");
  else if (data instanceof Uint8Array || data instanceof ArrayBuffer) size = data.byteLength;
  if (size !== undefined) response.headers.set("content-length", String(size));
  return response;
}

/// A text answer (`c.text`, or `c.body` with a string or bytes) carries its exact `content-length`, as axum sent a
/// `String`/`&str`/`Bytes` body with its size known up front; the JSON rejections layer reads only such bodies.
function sizeTextAnswers(c: Context<OmzEnv>): void {
  const text = c.text.bind(c);
  const body = c.body.bind(c);
  c.text = ((data: string, ...rest: unknown[]) =>
    sized((text as (...args: unknown[]) => Response)(data, ...rest), data)) as typeof c.text;
  c.body = ((data: unknown, ...rest: unknown[]) =>
    sized((body as (...args: unknown[]) => Response)(data, ...rest), data)) as typeof c.body;
}
