import { describe, expect, test } from "bun:test";

import { ANA, BO, RW, TestDb, person, user } from "../m3/search/fixture.ts";
import { FetchError, MAX_PAGE_BYTES, type Policy, page } from "./fetch.ts";
import { FETCHES_PER_MINUTE, Provider, one, web } from "./index.ts";

// The Rust test installs the rustls crypto provider first; Bun's TLS needs nothing.

const HEAD = `<html><head><title>Fallback</title><meta property="og:title" content="Hello &amp; welcome">
<meta property="og:description" content="A page"><meta property="og:site_name" content="Example">
<meta property="og:type" content="article"><link rel="canonical" href="/canonical"></head><body>`;

function uuidFromU128(n: number): string {
  const hex = n.toString(16).padStart(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function loopback(host: string): string[] {
  switch (host) {
    case "private.example.com":
      return ["10.0.0.1"];
    case "mixed.example.com":
      return ["127.0.0.1", "192.168.0.1"];
    case "nowhere.example.com":
      return [];
    default:
      return ["127.0.0.1"];
  }
}

function html(body: string): Response {
  return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
}

function moved(to: string): Response {
  return new Response(null, { status: 302, headers: { location: to } });
}

const get = (path: string, host: string): string => `http://${host}${path}`;

function hop(n: number): Response {
  return moved(n === 0 ? "/page" : `/hop/${n - 1}`);
}

const SLEEPS = new Set<ReturnType<typeof setTimeout>>();

function site(): { port: number; stop: () => void } {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const hopped = /^\/hop\/(\d+)$/.exec(path);
      if (hopped) {
        return hop(Number(hopped[1]));
      }
      switch (path) {
        case "/page":
          return html(HEAD);
        case "/to-private":
          return moved("http://private.example.com/page");
        case "/to-ip":
          return moved("http://127.0.0.1/page");
        case "/no-location":
          return new Response(null, { status: 301 });
        case "/missing":
          return new Response(null, { status: 404 });
        case "/json":
          return new Response("{}", { headers: { "content-type": "application/json" } });
        case "/gzip":
          return new Response("x", { headers: { "content-type": "text/html", "content-encoding": "gzip" } });
        case "/huge":
          return html(`<html><head><title>Big</title>${" ".repeat(MAX_PAGE_BYTES * 2)}`);
        case "/untitled":
          return html("<html><head></head>");
        case "/slow":
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              SLEEPS.delete(timer);
              resolve();
            }, 30_000);
            SLEEPS.add(timer);
          });
          return html(HEAD);
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  return {
    port: server.port ?? 0,
    stop: () => {
      for (const timer of SLEEPS) {
        clearTimeout(timer);
      }
      SLEEPS.clear();
      void server.stop(true);
    },
  };
}

function local(port: number): Policy {
  return { kind: "LoopbackForTests", port, resolve: loopback };
}

function soon(secs: number): number {
  return performance.now() + secs * 1000;
}

async function refusal(work: Promise<unknown>): Promise<FetchError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof FetchError) {
      return error;
    }
    throw error;
  }
  throw new Error("the fetch succeeded");
}

function urlencode(s: string): string {
  let out = "";
  for (const b of new TextEncoder().encode(s)) {
    const ch = String.fromCharCode(b);
    if (/[A-Za-z0-9\-_.~/]/.test(ch)) {
      out += ch;
    } else {
      out += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

describe("unfurl pg", () => {
  test(
    "pinned fetcher against a local server",
    async () => {
      const server = site();
      try {
        const policy = local(server.port);
        const fetched = await page(policy, get("/hop/2", "site.example.com"), [], soon(10));
        expect(fetched.url.key).toBe("http://site.example.com/page");
        expect(fetched.truncated).toBe(true); // the read stops at the body
        const error = (path: string, host: string) =>
          refusal(page(policy, get(path, host), ["work.example.com"], soon(10)));
        expect((await error("/hop/3", "site.example.com")).kind).toBe("TooManyRedirects");
        expect((await error("/to-private", "site.example.com")).kind).toBe("PrivateAddress");
        expect((await error("/to-ip", "site.example.com")).kind).toBe("RedirectRefused");
        expect((await error("/page", "private.example.com")).kind).toBe("PrivateAddress");
        // one bad answer refuses all
        expect((await error("/page", "mixed.example.com")).kind).toBe("PrivateAddress");
        expect((await error("/page", "nowhere.example.com")).kind).toBe("Dns");
        // the server's own domain
        expect((await error("/page", "work.example.com")).kind).toBe("Url");
        expect((await error("/no-location", "site.example.com")).kind).toBe("RedirectWithoutLocation");
        const missing = await error("/missing", "site.example.com");
        expect([missing.kind, missing.status]).toEqual(["Status", 404]);
        expect((await error("/json", "site.example.com")).kind).toBe("ContentType");
        expect((await error("/gzip", "site.example.com")).kind).toBe("Encoding");
        const huge = await page(policy, get("/huge", "site.example.com"), [], soon(10));
        expect([huge.body.length, huge.truncated]).toEqual([MAX_PAGE_BYTES, true]);
        const started = performance.now();
        const slow = await refusal(page(policy, get("/slow", "site.example.com"), [], soon(1)));
        expect(slow.kind).toBe("Timeout");
        expect(performance.now() - started).toBeLessThan(5000);
        expect((await refusal(page(policy, "http://site.example.com/page", [], performance.now()))).kind).toBe(
          "Timeout",
        );
        expect((await refusal(page({ kind: "Public" }, "http://localhost/", [], soon(5)))).kind).toBe("Url");

        const card = await web(policy, get("/page", "www.site.example.com"), []);
        if (card === null) {
          throw new Error("no card");
        }
        expect(card.title).toBe("Hello & welcome");
        expect(card.summary).toBe("A page");
        expect(card.site_name).toBe("Example");
        expect([card.kind, card.provider]).toEqual(["article", Provider.Web]);
        expect(card.provider_label).toBe("site.example.com");
        expect(card.canonical_url).toBe("http://www.site.example.com/canonical");
        expect(await web(policy, get("/untitled", "site.example.com"), [])).toBeNull();
        expect(await web(policy, get("/missing", "site.example.com"), [])).toBeNull();
      } finally {
        server.stop();
      }
    },
    60_000,
  );

  test(
    "internal links answer per caller",
    async () => {
      const db = await TestDb.create();
      if (db === null) {
        return;
      }
      const server = site();
      try {
        const eng = await db.space("ENG", [
          [person(ANA), 3],
          [person(BO), 1],
        ]);
        const anaOnly = await db.acl([[person(ANA), 3]]);
        const open = await db.page(eng, "Runbook", "Restart the pump first.");
        const secret = await db.pageIn(eng, anaOnly, null, ["Secret plan", "x"]);
        const card = async (who: string, link: string): Promise<any> => {
          const [status, body] = await db.get(user(who, RW), `/api/v1/docs/unfurl?url=${urlencode(link)}`);
          expect(status).toBe(200);
          return body;
        };
        let ana = await card(ANA, `/app/docs/ENG/${open}`);
        expect([ana.title, ana.summary, ana.restricted, ana.page_id]).toEqual([
          "Runbook",
          "Restart the pump first.",
          false,
          open,
        ]);
        expect(ana.provider).toBe("docs");
        const bo = await card(BO, `/d/${secret}`);
        expect([bo.title, bo.restricted, bo.page_id]).toEqual([null, true, null]);
        ana = await card(ANA, `/d/${secret}`);
        expect(ana.title).toBe("Secret plan");
        const gone = await card(ANA, `/d/${uuidFromU128(5)}`);
        expect(gone.restricted).toBe(true); // a missing page looks like a hidden one
        expect(await card(ANA, "/app/chat")).toBeNull();
        expect(await card(ANA, "http://127.0.0.1/admin")).toBeNull();
        expect(await card(ANA, "https://localhost/")).toBeNull();
        expect(await card(ANA, "")).toBeNull();
        expect(await card(ANA, `https://example.com/${"a".repeat(8200)}`)).toBeNull();
        const [status] = await db.get(user(ANA, []), "/api/v1/docs/unfurl?url=/d/x");
        expect(status).toBe(403);

        const policy = local(server.port);
        const caller = await db.caller(BO, RW);
        const link = "http://site.example.com/page";
        expect(await one(db.state, caller, policy, link)).not.toBeNull();
        for (let n = 1; n < FETCHES_PER_MINUTE; n += 1) {
          const missing = `http://site.example.com/missing?n=${n}`;
          expect(await one(db.state, caller, policy, missing)).toBeNull();
        }
        const fresh = "http://site.example.com/page?fresh";
        // the per-minute fetch budget is spent
        expect(await one(db.state, caller, policy, fresh)).toBeNull();
        // a cached preview costs no fetch
        expect(await one(db.state, caller, policy, link)).not.toBeNull();
        const anaCaller = await db.caller(ANA, RW);
        // the budget is per person
        expect(await one(db.state, anaCaller, policy, fresh)).not.toBeNull();
      } finally {
        server.stop();
        await db.close();
      }
    },
    120_000,
  );
});
