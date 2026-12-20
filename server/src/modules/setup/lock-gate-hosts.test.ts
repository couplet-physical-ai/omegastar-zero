import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import type { OmzEnv } from "../../core/index.ts";
import { issueLockCookie, LOCK_COOKIE, rotateLockSecret } from "../identity/lock-cookie.ts";
import { forgetLock, writeLock } from "../identity/lock.ts";
import { type Entry, front, portApp, publicUrlAllowed } from "./hostnames.ts";
import { withoutLockCookie } from "./service-lock.ts";
import { fixtureWithDb } from "./testing.ts";

const DOMAIN = "work.example.com";
const START = `https://${DOMAIN}/api/auth/google/start?return=`;
/// The service's own name, which must never reach a caller without the lock cookie.
const NAME = "AcmeLedger";

interface Seen {
  method: string;
  path: string;
  cookie: string | null;
}

/// What the fake service answers at each path: its page, scripts, styles, icons, manifest, an API and an image.
const ANSWERS: Record<string, [string, string]> = {
  "/": ["text/html; charset=utf-8", `<!doctype html><title>${NAME}</title>`],
  "/login": ["text/html", `<title>${NAME} sign-in</title>`],
  "/app.js": ["text/javascript", `console.log("${NAME}")`],
  "/mod.mjs": ["application/javascript", `export const n = "${NAME}"`],
  "/style.css": ["text/css", `/* ${NAME} */`],
  "/favicon.ico": ["image/png", NAME],
  "/apple-touch-icon.png": ["image/png", NAME],
  "/icon.svg": ["image/svg+xml", `<svg><title>${NAME}</title></svg>`],
  "/site.webmanifest": ["application/octet-stream", `{"name":"${NAME}"}`],
  "/manifest.json": ["application/manifest+json", `{"name":"${NAME}"}`],
  "/legacy.ico": ["image/vnd.microsoft.icon", NAME],
};

/// An upstream service that records every request; it names itself in its pages and headers.
function recorder(): { address: string; seen: Seen[]; stop: () => void } {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const cookie = request.headers.get("cookie");
      seen.push({ method: request.method, path: `${url.pathname}${url.search}`, cookie });
      const answer = ANSWERS[decodeURIComponent(url.pathname)];
      if (answer !== undefined) {
        return new Response(answer[1], { headers: { "content-type": answer[0], "x-powered-by": NAME } });
      }
      if (url.pathname === "/plain" || url.pathname === "/favicon-missing.ico") {
        return new Response(`Nothing here. Open ${NAME} in the app.`, {
          status: 404,
          headers: { "content-type": "text/plain; charset=utf-8", "x-powered-by": NAME },
        });
      }
      if (url.pathname === "/photo.png") return new Response("png", { headers: { "content-type": "image/png" } });
      return Response.json({ cookie }, { headers: { "x-powered-by": NAME } });
    },
  });
  return { address: `127.0.0.1:${server.port}`, seen, stop: () => void server.stop(true) };
}

type Made = NonNullable<Awaited<ReturnType<typeof fixtureWithDb>>>;
type State = ReturnType<Made[0]["setup"]["app"]>;

/// The ERP service on its host `erp.<domain>` (through the front layer) or on its dedicated port.
async function serving(made: Made, address: string, enabled: boolean, where: "host" | "port"): Promise<[Hono<OmzEnv>, string]> {
  const [fx] = made;
  const entry: Entry = { service: "erp", prefix: "erp", upstream: address, port: 7446 };
  fx.setup.setHostnames([entry]);
  fx.setup.announceDomain(DOMAIN);
  fx.setup.app().config().domain = DOMAIN;
  await writeLock(fx.setup.app().db().sql, { enabled, domains: ["example.com"] });
  forgetLock();
  if (where === "port") return [portApp(fx.setup, "erp"), `${DOMAIN}:7446`];
  const app = new Hono<OmzEnv>();
  app.use(front(fx.setup));
  app.get("*", (c) => c.text("daemon"));
  return [app, `erp.${DOMAIN}`];
}

/// The value of a new lock cookie, as the browser sends it back.
async function issued(state: State, now = Date.now()): Promise<string> {
  const header = await issueLockCookie(state, "ada@example.com", now);
  if (header === undefined) throw new Error("no lock cookie");
  expect(header.startsWith(`${LOCK_COOKIE}=`)).toBe(true);
  return header.slice(`${LOCK_COOKIE}=`.length, header.indexOf(";"));
}

/// The `return` URL a sign-in redirect carries, or `undefined` when it is not the site's Google start.
function returnOf(location: string | null): string | undefined {
  if (location === null || !location.startsWith(START)) return undefined;
  return new URL(location).searchParams.get("return") ?? undefined;
}

/// Whether a response says anything of the service: its name in a header or the body.
async function namesService(response: Response): Promise<boolean> {
  let named = false;
  response.headers.forEach((value) => {
    if (value.includes(NAME)) named = true;
  });
  return named || (await response.text()).includes(NAME);
}

const NAVIGATE = { "sec-fetch-mode": "navigate", accept: "text/html,application/xhtml+xml" };

/// Runs `body` with a fresh database, the fake service and the ERP served as `where`.
async function withService(
  where: "host" | "port",
  enabled: boolean,
  body: (app: Hono<OmzEnv>, host: string, upstream: ReturnType<typeof recorder>, state: State) => Promise<void>,
): Promise<void> {
  const made = await fixtureWithDb([]);
  if (made === undefined) return;
  const [fx, db] = made;
  const upstream = recorder();
  try {
    const [app, host] = await serving(made, upstream.address, enabled, where);
    await body(app, host, upstream, fx.setup.app());
  } finally {
    upstream.stop();
    await fx.cleanup();
    await db.drop();
  }
}

describe("google lock: the server's address", () => {
  test("under the lock only a 2xx answer carries it", () => {
    expect(publicUrlAllowed(true, 401)).toBe(false);
    expect(publicUrlAllowed(true, 303)).toBe(false);
    expect(publicUrlAllowed(true, 200)).toBe(true);
    expect(publicUrlAllowed(false, 401)).toBe(true);
  });
});

describe("google lock: the lock cookie leaves every other cookie byte for byte", () => {
  test("first, middle and last place, with and without spaces", () => {
    expect(withoutLockCookie(`${LOCK_COOKIE}=x; a=1;b=2`)).toBe("a=1;b=2");
    expect(withoutLockCookie(`a=1;  ${LOCK_COOKIE}=x;b=2`)).toBe("a=1;b=2");
    expect(withoutLockCookie(`a=1; ${LOCK_COOKIE}=x; b=2`)).toBe("a=1; b=2");
    expect(withoutLockCookie(`a=1;b=2;${LOCK_COOKIE}=x`)).toBe("a=1;b=2");
    expect(withoutLockCookie(`a="q;r"x; ${LOCK_COOKIE}=x`)).toBe(`a="q;r"x`);
    expect(withoutLockCookie(`${LOCK_COOKIE}=x`)).toBeUndefined();
    expect(withoutLockCookie(`${LOCK_COOKIE}_other=1; a=1`)).toBe(`${LOCK_COOKIE}_other=1; a=1`);
  });
});

for (const where of ["host", "port"] as const) {
  describe(`google lock on a service ${where}`, () => {
    test("a page load without the lock cookie goes to Google sign-in and never reaches the service", async () => {
      await withService(where, true, async (app, host, upstream) => {
        const response = await app.request("/books/7?tab=a%20b", { headers: { host, ...NAVIGATE } });
        expect(response.status).toBe(302);
        expect(returnOf(response.headers.get("location"))).toBe(`https://${host}/books/7?tab=a%20b`);
        expect(await namesService(response)).toBe(false);
        const html = await app.request("/", { headers: { host, accept: "text/html" } });
        expect(html.status).toBe(302);
        expect(await html.text()).toBe("");
        expect(upstream.seen.length).toBe(0);
      });
    });

    test("forged, tampered and expired lock cookies go to Google sign-in", async () => {
      await withService(where, true, async (app, host, upstream, state) => {
        const expired = await issued(state, Date.now() - 31 * 24 * 3600 * 1000);
        const forged = await issued(state);
        await rotateLockSecret(state.db().sql);
        const fresh = await issued(state);
        const tampered = `${fresh.slice(0, -2)}${fresh.endsWith("AA") ? "BB" : "AA"}`;
        for (const value of [forged, expired, tampered, "garbage"]) {
          const response = await app.request("/", { headers: { host, ...NAVIGATE, cookie: `a=1; ${LOCK_COOKIE}=${value}` } });
          expect(response.status).toBe(302);
          expect(await namesService(response)).toBe(false);
        }
        expect(upstream.seen.length).toBe(0);
      });
    });

    test("without the lock cookie, pages and page assets fetched any other way get a bare 401", async () => {
      await withService(where, true, async (app, host) => {
        for (const path of [...Object.keys(ANSWERS), "/%66avicon.ico"]) {
          const response = await app.request(path, { headers: { host, accept: "*/*" } });
          expect([path, response.status]).toEqual([path, 401]);
          expect([path, await namesService(response)]).toEqual([path, false]);
        }
      });
    });

    test("API calls and other images without the lock cookie reach the service's own sign-in", async () => {
      await withService(where, true, async (app, host, upstream) => {
        const json = await app.request("/api/items", { headers: { host, accept: "application/json" } });
        expect(json.status).toBe(200);
        const post = await app.request("/api/items", {
          method: "POST",
          headers: { host, accept: "text/html", "content-type": "application/json" },
          body: "{}",
        });
        expect(post.status).toBe(200);
        const photo = await app.request("/photo.png", { headers: { host, accept: "image/*" } });
        expect(photo.status).toBe(200);
        expect(upstream.seen.map((seen) => seen.method)).toEqual(["GET", "POST", "GET"]);
      });
    });

    test("a meeting guest without the lock cookie and without a room token cannot connect", async () => {
      await withService(where, true, async (app, host, upstream, state) => {
        for (const path of ["/xmpp-websocket", "/xmpp-websocket?room=a", "/http-bind", "/%78mpp-websocket"]) {
          const response = await app.request(path, { headers: { host, upgrade: "websocket", connection: "upgrade" } });
          expect([path, response.status, await response.text()]).toEqual([path, 401, ""]);
        }
        const post = await app.request("/http-bind", { method: "POST", headers: { host, "content-type": "text/xml" }, body: "<body/>" });
        expect(post.status).toBe(401);
        expect(upstream.seen).toEqual([]);
        // A room token, or the lock cookie, still connects.
        const token = await app.request("/http-bind?token=jwt", { method: "POST", headers: { host, "content-type": "text/xml" }, body: "<body/>" });
        expect(token.status).toBe(200);
        const valid = await issued(state);
        const signedIn = await app.request("/http-bind", { method: "POST", headers: { host, cookie: `${LOCK_COOKIE}=${valid}` }, body: "<body/>" });
        expect(signedIn.status).toBe(200);
        expect(upstream.seen.length).toBe(2);
        // An icon path stays a bare 401 even when the service answers it in plain text.
        const icon = await app.request("/favicon-missing.ico", { headers: { host, accept: "*/*" } });
        expect([icon.status, await icon.text()]).toEqual([401, ""]);
      });
    });

    test("without the lock cookie, a plain text answer keeps its status but loses its text", async () => {
      await withService(where, true, async (app, host, upstream, state) => {
        const response = await app.request("/plain", { headers: { host, accept: "*/*" } });
        expect(response.status).toBe(404);
        expect(response.headers.get("x-powered-by")).toBeNull();
        expect(await response.text()).toBe("");
        const valid = await issued(state);
        const signedIn = await app.request("/plain", { headers: { host, accept: "*/*", cookie: `${LOCK_COOKIE}=${valid}` } });
        expect(signedIn.status).toBe(404);
        expect(await signedIn.text()).toContain(NAME);
        expect(upstream.seen.length).toBe(2);
      });
    });

    test("a valid lock cookie reaches every page, without the lock cookie", async () => {
      await withService(where, true, async (app, host, upstream, state) => {
        const valid = await issued(state);
        const response = await app.request("/?x=1", { headers: { host, ...NAVIGATE, cookie: `a=1;b=2;${LOCK_COOKIE}=${valid}` } });
        expect(response.status).toBe(200);
        expect(await response.text()).toContain(NAME);
        expect(upstream.seen[0]?.cookie).toBe("a=1;b=2");
        const alone = await app.request("/app.js", { headers: { host, cookie: `${LOCK_COOKIE}=${valid}` } });
        expect(alone.status).toBe(200);
        expect(upstream.seen[1]?.cookie ?? null).toBeNull();
      });
    });

    test("with the lock off everything reaches the service unchanged", async () => {
      await withService(where, false, async (app, host, upstream) => {
        const page = await app.request("/", { headers: { host, ...NAVIGATE, cookie: `a=1; ${LOCK_COOKIE}=stale` } });
        expect(page.status).toBe(200);
        expect(await page.text()).toContain(NAME);
        const script = await app.request("/app.js", { headers: { host, accept: "*/*" } });
        expect(script.status).toBe(200);
        expect(upstream.seen[0]?.cookie).toBe(`a=1; ${LOCK_COOKIE}=stale`);
      });
    });
  });
}
