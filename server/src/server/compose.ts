//! Router composition follows axum 0.8 and matchit 0.8. Route matching is independent of registration order.
//! Static segments beat parameters, which beat catch-alls, with backtracking.
//! A matching route with a wrong method answers 405 with axum's `Allow` header.
//! A less specific route with the requested method cannot override a 405.
//!
//! Each matched path runs only its owner's handlers and layers in a copy of its Hono router. Module middleware
//! therefore stays within the module's paths.
//!
//! The server router and Core's `moduleApp` test helper both use the compositor.
//! Module tests therefore exercise production routing.

import type { Context, MiddlewareHandler } from "hono";
import FindMyWay from "find-my-way";
import { Hono } from "hono";
import type { Result, Router } from "hono/router";
import { RegExpRouter } from "hono/router/reg-exp-router";
import { SmartRouter } from "hono/router/smart-router";
import { TrieRouter } from "hono/router/trie-router";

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

// The composed app.

/// The routes of `root` behind `layers` (outermost first); paths no route matches go to `fallback`.
export function compose(root: Node, fallback: Fallback, layers: MiddlewareHandler<OmzEnv>[]): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.onError(renderError);
  app.use("*", sizeHead);
  for (const layer of layers) app.use("*", layer);
  app.all("*", async (c) => {
    const route = root.match(uriPath(c.req.url));
    return route === undefined ? fallback(c) : answer(route, c, fallback);
  });
  return app;
}

/// The GET answer, including its body, is stored for each HEAD request. The listener gives it to Bun.
/// Bun answers HEAD like hyper. Known-size strings, bytes, JSON, blobs and files get exact `content-length` values.
///
/// Streams have no length. Bun cancels them after at most the requested chunk.
/// Generated bodies such as exports do not run to completion. The compositor never reads a body.
export const HEAD_ANSWERS = new WeakMap<Request, Response>();

/// axum's top-level route gives layers the GET answer, including its body, for a HEAD request.
/// [`HEAD_ANSWERS`] keeps the body for the listener. In-process callers receive the answer without a body.
/// An existing `content-length` remains. 1xx, 204 and 304 answers carry no size.
const sizeHead: MiddlewareHandler<OmzEnv> = async (c, next) => {
  await next();
  if (c.req.method !== "HEAD") return;
  const response = c.res;
  HEAD_ANSWERS.set(c.req.raw, response);
  const status = response.status;
  if (status < 200 || status === 204 || status === 304) return;
  const headers = new Headers(response.headers);
  if (!headers.has("content-length") && response.body === null) headers.set("content-length", "0");
  c.res = undefined;
  c.res = new Response(null, { status, statusText: response.statusText, headers });
};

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
  /// The answer to a HEAD request before Hono drops its body.
  full?: Response;
}

/// Returns one route entry per path in `owner`. Each entry forwards requests to a copy of the owner's router.
/// The copy excludes handlers from other paths, so it answers only the path selected by matchit.
/// Hono alone executes matching methods and paths in registration order.
/// Other paths remain only when their `use` or `all` handlers call `next`.
export function routesOf(owner: Owner): [Segment[], Route][] {
  const { groups, entryGroups } = groupsOf(owner.app);
  const entries = owner.app.routes;
  return groups.map((group, index) => {
    // Built on the route's first request, so a start does not build a router for every path.
    let sub: Hono<OmzEnv> | undefined;
    const build = (): Hono<OmzEnv> =>
      wrap(owner.app, (entry, handler) => {
        const belongs = entryGroups[entry] ?? [];
        if (belongs.length === 0 || belongs.includes(index)) return true;
        return entries[entry]?.method.toUpperCase() === "ALL" && arity(handler) >= 2;
      });
    const forward = async (c: Context<OmzEnv>): Promise<Response | null> => {
      sub ??= build();
      const env = carrier(c);
      const response = await sub.fetch(c.req.raw, env);
      // A HEAD request gets the GET answer with its body, as axum's layers saw it; the top strips it.
      return response.headers.has(UNROUTED) ? null : (env[CARRIED].full ?? response);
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
  const sub = new Hono<OmzEnv>({ router: new EmptySegments() });
  sub.onError(renderError);
  sub.use("*", async (c, next) => {
    const carried = (c.env as Record<symbol, Carried | undefined> | undefined)?.[CARRIED];
    if (carried !== undefined) {
      if (carried.actor !== undefined) c.set("actor", carried.actor);
      c.set("peer", carried.peer);
    }
    sizeTextAnswers(c);
    await next();
    if (carried !== undefined && c.req.method === "HEAD") carried.full = c.res;
  });
  sub.route("/", kept);
  sub.notFound(() => new Response(null, { status: 404, headers: { [UNROUTED]: "1" } }));
  return sub;
}

/// Takes the place of an empty path segment while Hono matches.
/// A decoded path never holds a lone surrogate, so the stand-in cannot clash with a real segment.
const EMPTY_SEGMENT = "\uD800";

/// Hono's default router, except that a parameter also matches an empty segment before the last one.
/// matchit 0.8 matched `/pages/{id}/comments` against `/pages//comments` with an empty `id`.
/// Hono's own parameters need at least one character.
export class EmptySegments<T> implements Router<T> {
  name = "EmptySegments";
  readonly #inner: Router<T> = new SmartRouter<T>({ routers: [new RegExpRouter<T>(), new TrieRouter<T>()] });

  add(method: string, path: string, handler: T): void {
    this.#inner.add(method, path, handler);
  }

  match(method: string, path: string): Result<T> {
    const filled = fillEmptySegments(path);
    const result = this.#inner.match(method, filled);
    return filled === path ? result : emptyParams(result);
  }
}

/// `path` with [`EMPTY_SEGMENT`] in each empty segment but the last.
/// matchit never matched a parameter against an empty last segment.
export function fillEmptySegments(path: string): string {
  if (!path.includes("//")) return path;
  const parts = path.split("/");
  for (let i = 1; i < parts.length - 1; i++) if (parts[i] === "") parts[i] = EMPTY_SEGMENT;
  return parts.join("/");
}

/// A parameter value with each [`EMPTY_SEGMENT`] removed again; a group that matched nothing stays `undefined`.
function unfilled(value: string | undefined): string {
  return typeof value === "string" ? value.replaceAll(EMPTY_SEGMENT, "") : (value as unknown as string);
}

/// The match with the empty segments back in every parameter value.
function emptyParams<T>(result: Result<T>): Result<T> {
  if (result.length === 2) return [result[0], result[1].map(unfilled)];
  return [
    result[0].map(([handler, params]): [T, Record<string, string>] => {
      const cleaned: Record<string, string> = {};
      for (const [key, value] of Object.entries(params)) cleaned[key] = unfilled(value);
      return [handler, cleaned];
    }),
  ];
}

/// The fetch environment for an owner's router: the listener's (its Bun server for WebSockets, an agent call
/// marker) plus the actor and peer of this request.
function carrier(c: Context<OmzEnv>): Record<symbol, Carried> & { [CARRIED]: Carried } {
  const base = c.env as object | undefined;
  const env = Object.create(typeof base === "object" && base !== null ? base : null) as Record<symbol, Carried> & {
    [CARRIED]: Carried;
  };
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

// Path matching, as matchit 0.8.

export type Segment =
  | { kind: "static"; text: string }
  | { kind: "param"; re: RegExp | null }
  /// The rest of the path, at least one byte (axum's `{*rest}`).
  | { kind: "catch_all"; re: RegExp | null };

/// Hono's `:name` syntax marks a parameter. `:name{regex}` adds a pattern.
/// A final pattern that spans segments becomes a catch-all.
/// A trailing `*` captures the rest of the path. An optional `:name?` expands to two paths.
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

/// The tail of a parameter or catch-all route stores its segment count and catch-all pattern.
interface Tail {
  count: number;
  re: RegExp | null;
}

/// matchit rejects an empty final parameter segment and requires a non-empty catch-all rest.
/// A raw-path constraint enforces matchit's empty-parameter and non-empty catch-all rules in find-my-way.
/// find-my-way then backtracks when a route fails.
/// The constraint's `get` method also reads values stored by `set`.
const tail = {
  name: "tail",
  deriveConstraint: () => "",
  storage() {
    const stored = new Map<Tail, number>();
    const fits = (t: Tail, path: string): boolean => {
      const rest = path.split("/").slice(t.count).join("/");
      return rest !== "" && (t.re === null || t.re.test(rest));
    };
    return {
      get: (value: Tail | string): number | null => {
        if (typeof value !== "string") return stored.get(value) ?? null;
        let handlers = 0;
        for (const [t, bits] of stored) if (fits(t, value)) handlers |= bits;
        return handlers;
      },
      set: (value: Tail, bits: number): void => void stored.set(value, bits),
    };
  },
} as unknown as FindMyWay.ConstraintStrategy<FindMyWay.HTTPVersion.V1>;

/// A segment in find-my-way's syntax.
function pathPart(segment: Segment, index: number): string {
  if (segment.kind === "static") return segment.text.replaceAll(":", "::");
  return segment.kind === "catch_all" ? "*" : `:p${index}${segment.re === null ? "" : `(${segment.re.source})`}`;
}

/// find-my-way matches as matchit 0.8 did: static segments beat parameters, which beat catch-alls.
/// Matching backtracks and uses the raw path. Escaped `%` preserves bytes through find-my-way decoding.
export class Node {
  readonly #router = FindMyWay({ maxParamLength: Infinity, allowUnsafeRegex: true, constraints: { tail } });
  readonly #paths = new Set<string>();

  /// Adds `route` at `segments`; a path that already has a route keeps the first.
  insert(segments: Segment[], route: Route): void {
    const path = `/${segments.map(pathPart).join("/")}`;
    if (this.#paths.has(path)) return;
    this.#paths.add(path);
    const last = segments.at(-1);
    const re = last?.kind === "catch_all" ? last.re : null;
    const constraints = last === undefined || last.kind === "static" ? {} : { tail: { count: segments.length, re } };
    this.#router.on("GET", path, { constraints }, () => undefined, route);
  }

  /// The route for the raw path `path`.
  match(path: string): Route | undefined {
    return (this.#router.find("GET", path.replaceAll("%", "%25"), { tail: path })?.store as Route | null) ?? undefined;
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

/// Text answers from `c.text` or `c.body` with strings or bytes carry an exact `content-length`.
/// axum knew the size of `String`, `&str` and `Bytes` bodies up front.
/// The JSON rejections layer reads only bodies with a known size.
function sizeTextAnswers(c: Context<OmzEnv>): void {
  const text = c.text.bind(c);
  const body = c.body.bind(c);
  c.text = ((data: string, ...rest: unknown[]) =>
    sized((text as (...args: unknown[]) => Response)(data, ...rest), data)) as typeof c.text;
  c.body = ((data: unknown, ...rest: unknown[]) =>
    sized((body as (...args: unknown[]) => Response)(data, ...rest), data)) as typeof c.body;
}
