// Middleware for Hono and Express. Neither framework is imported: the handlers only use what both pass in.
import { type Actor, type VerifyOptions, refusal, verifyActor } from "./actor";

export interface GuardOptions {
  /** Permissions the caller must hold, such as `procure:approve`. */
  require?: string | readonly string[];
  /** Let anonymous callers through with a `null` actor, for public paths. */
  optional?: boolean;
  verify?: VerifyOptions;
}

const required = (options: GuardOptions): readonly string[] =>
  options.require === undefined ? [] : typeof options.require === "string" ? [options.require] : options.require;

/** Hono variables the middleware sets: `c.get("actor")`. */
export type OmzVariables = { actor: Actor | null };

/** The parts of Hono's context the middleware uses. */
export interface HonoContextLike {
  req: { raw: Request };
  set(key: "actor", value: Actor | null): void;
  json(body: unknown, status?: number): Response;
}

/**
 * Hono middleware: verifies `X-Omz-Actor`, answers `401` or `403` like the server does,
 * and puts the actor in `c.get("actor")`.
 *
 * ```ts
 * const app = new Hono<{ Variables: OmzVariables }>();
 * app.use("/api/v1/hello/*", omzHono());
 * app.post("/api/v1/hello/greetings", omzHono({ require: "hello:write" }), (c) => …);
 * ```
 */
export function omzHono(options: GuardOptions = {}) {
  return async (c: HonoContextLike, next: () => Promise<void>): Promise<Response | void> => {
    const actor = await verifyActor(c.req.raw, options.verify);
    const refused = actor === null && options.optional ? null : refusal(actor, required(options));
    if (refused) return c.json(refused.body, refused.status);
    c.set("actor", actor);
    await next();
  };
}

/** The parts of Express's request the middleware uses; it adds `omzActor`. */
export interface ExpressRequestLike {
  headers: Record<string, string | string[] | undefined>;
  omzActor?: Actor | null;
}

export interface ExpressResponseLike {
  status(code: number): ExpressResponseLike;
  json(body: unknown): unknown;
  locals?: Record<string, unknown>;
}

/**
 * Express middleware: verifies `X-Omz-Actor`, answers `401` or `403` like the server does,
 * and puts the actor in `req.omzActor` and `res.locals.actor`.
 */
export function omzExpress(options: GuardOptions = {}) {
  return (req: ExpressRequestLike, res: ExpressResponseLike, next: () => void): void => {
    // verifyActor answers null for every bad or missing token, so there is no error to pass on.
    void verifyActor(req.headers, options.verify).then((actor) => {
      const refused = actor === null && options.optional ? null : refusal(actor, required(options));
      if (refused) {
        res.status(refused.status).json(refused.body);
        return;
      }
      req.omzActor = actor;
      if (res.locals) res.locals.actor = actor;
      next();
    });
  };
}
