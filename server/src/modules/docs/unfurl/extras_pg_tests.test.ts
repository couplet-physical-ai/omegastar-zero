import { describe, expect, test } from "bun:test";

import { OmzError } from "../../../core/index.ts";
import { ANA, BO, RW, TestDb, person, user } from "../m3/search/fixture.ts";
import { Image, type Policy } from "./fetch.ts";
import { type ImageQuery, MAX_BATCH, batchWith, imageReply, imageWith, one, signAll } from "./index.ts";
import * as sign from "./sign.ts";
import { IMAGE_PATH } from "./sign.ts";

// The Rust tests install the rustls crypto provider first; Bun's TLS needs nothing.

function png(width: number, height: number): Uint8Array {
  const head = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52];
  const bytes = new Uint8Array(head.length + 8 + 9);
  bytes.set(head, 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(head.length, width);
  view.setUint32(head.length + 4, height);
  bytes.set([8, 6, 0, 0, 0, 0, 0, 0, 0], head.length + 8);
  return bytes;
}

function typed(mime: string, body: Uint8Array): Response {
  return new Response(body, { headers: { "content-type": mime } });
}

function html(body: string): Response {
  return typed("text/html", new TextEncoder().encode(body));
}

function resolve(host: string): string[] {
  return host === "private.example.com" ? ["10.0.0.1"] : ["127.0.0.1"];
}

class Site {
  constructor(
    readonly port: number,
    readonly counts: { images: number; pages: number; slow: number },
    readonly stop: () => void,
  ) {}

  policy(): Policy {
    return { kind: "LoopbackForTests", port: this.port, resolve };
  }
}

function site(): Site {
  const counts = { images: 0, pages: 0, slow: 0 };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      switch (new URL(request.url).pathname) {
        case "/article":
          counts.pages += 1;
          return html(`<html><head><title>Fallback</title>
<meta property="og:title" content="Launch notes"><meta property="og:description" content="What shipped">
<meta property="og:image" content="/hero.png"><link rel="icon" href="/icon.png" sizes="32x32">
<meta property="og:site_name" content="site.example.com"></head>`);
        case "/sized":
          return html(`<head><title>Sized</title><meta property="og:image" content="http://img.example.com/x.png">
<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"></head>`);
        case "/svg-hero":
          return html(`<head><title>Vector</title><meta property="og:image" content="/logo.svg"></head>`);
        case "/private-hero":
          return html(
            `<head><title>Private</title><meta property="og:image" content="http://private.example.com/a.png"></head>`,
          );
        case "/not-image-hero":
          return html(`<head><title>Liar</title><meta property="og:image" content="/fake.png"></head>`);
        case "/challenge":
          return html("<head><title>Just a moment...</title></head>");
        case "/login":
          return html("<head><title>Welcome</title></head>");
        case "/hero.png":
          counts.images += 1;
          return typed("image/png", png(640, 320));
        case "/icon.png":
          return typed("image/png", png(32, 32));
        case "/favicon.ico":
          return typed("image/png", png(16, 16));
        case "/fake.png":
          return typed("image/png", new TextEncoder().encode("<svg onload=alert(1)>"));
        case "/logo.svg":
          return typed("image/svg+xml", new TextEncoder().encode("<svg/>"));
        case "/blob":
          return typed("application/octet-stream", png(8, 8));
        case "/page.html":
          return html("<head><title>x</title></head>");
        case "/slow.png":
          // Not in the Rust table: the first fetch hangs until its client goes away, later ones answer.
          counts.slow += 1;
          if (counts.slow > 1) return typed("image/png", png(2, 2));
          return new Promise((done) => {
            const timer = setTimeout(() => done(typed("image/png", png(2, 2))), 30_000);
            request.signal.addEventListener("abort", () => {
              clearTimeout(timer);
              done(new Response(null, { status: 499 }));
            });
          });
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  return new Site(server.port ?? 0, counts, () => void server.stop(true));
}

function query(path: string): ImageQuery {
  const parsed = new URL(`http://x${path}`);
  const q: ImageQuery = { u: null, sig: null };
  for (const [k, v] of parsed.searchParams) {
    if (k === "u") {
      q.u = v;
    } else if (k === "sig") {
      q.sig = v;
    }
  }
  return q;
}

/** `url::form_urlencoded::byte_serialize`. */
function byteSerialize(s: string): string {
  return new URLSearchParams([["", s]]).toString().slice(1);
}

async function failure(work: Promise<unknown>): Promise<OmzError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof OmzError) {
      return error;
    }
    throw error;
  }
  throw new Error("it succeeded");
}

function post(path: string, body: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("unfurl extras pg", () => {
  test(
    "previews carry signed images and the proxy serves only what was signed",
    async () => {
      const db = await TestDb.create();
      if (db === null) {
        return;
      }
      const s = site();
      try {
        const ana = await db.caller(ANA, RW);
        const card = await one(db.state, ana, s.policy(), "http://site.example.com/article");
        if (card === null) {
          throw new Error("no card");
        }
        expect(card.title).toBe("Launch notes");
        expect(card.site_name).toBeNull(); // a site name that only repeats the domain
        expect([card.image_width, card.image_height]).toEqual([640, 320]);
        const image = card.image ?? "";
        expect(image.startsWith(`${IMAGE_PATH}?u=`)).toBe(true);
        const favicon = card.favicon_url ?? "";
        expect(favicon).toContain(byteSerialize("http://site.example.com/icon.png"));

        const pages = s.counts.pages;
        const again = await one(db.state, ana, s.policy(), "http://site.example.com/article");
        expect(s.counts.pages).toBe(pages); // the second card is cached
        expect(again?.image).toBe(card.image);

        const served = await imageWith(db.state, ana, s.policy(), query(image), 300);
        expect(served.mime()).toBe("image/png");
        const fetched = s.counts.images;
        await imageWith(db.state, ana, s.policy(), query(image), 300);
        expect(s.counts.images).toBe(fetched); // the image is cached

        const forged = query(image);
        forged.u = "http://site.example.com/icon.png";
        const missing = await failure(imageWith(db.state, ana, s.policy(), forged, 300));
        expect([missing.kind, missing.what]).toEqual(["not_found", "image"]);
        const unsigned: ImageQuery = { u: "http://site.example.com/hero.png", sig: null };
        await failure(imageWith(db.state, ana, s.policy(), unsigned, 300));

        const key = await sign.key(db.state);
        for (const path of ["/fake.png", "/logo.svg", "/page.html"]) {
          const signed = sign.proxied(key, `http://site.example.com${path}`);
          const refused = await failure(imageWith(db.state, ana, s.policy(), query(signed), 300));
          expect(refused.kind, path).toBe("not_found");
        }
        const priv = sign.proxied(key, "http://private.example.com/a.png");
        await failure(imageWith(db.state, ana, s.policy(), query(priv), 300));
        const blob = sign.proxied(key, "http://site.example.com/blob");
        // an unlabeled blob is served by what its bytes are
        expect((await imageWith(db.state, ana, s.policy(), query(blob), 300)).mime()).toBe("image/png");

        const bo = await db.caller(BO, RW);
        const icon = sign.proxied(key, "http://site.example.com/icon.png");
        await imageWith(db.state, bo, s.policy(), query(icon), 1);
        const fav = sign.proxied(key, "http://site.example.com/favicon.ico");
        const limited = await failure(imageWith(db.state, bo, s.policy(), query(fav), 1));
        expect([limited.kind, limited.status(), limited.code]).toEqual(["domain", 429, "docs_rate_limited"]);
        // a cached image costs no fetch
        await imageWith(db.state, bo, s.policy(), query(icon), 1);
        // one key per installation
        expect(await sign.key(db.state)).toEqual(key);
      } finally {
        s.stop();
        await db.close();
      }
    },
    60_000,
  );

  test(
    "walls and unusable images answer plain links or imageless cards",
    async () => {
      const db = await TestDb.create();
      if (db === null) {
        return;
      }
      const s = site();
      try {
        const ana = await db.caller(ANA, RW);
        const card = (path: string) => one(db.state, ana, s.policy(), `http://site.example.com${path}`);
        expect(await card("/challenge")).toBeNull();
        expect(await card("/login")).toBeNull();
        const sized = await card("/sized");
        if (sized === null) {
          throw new Error("no card");
        }
        expect([sized.image_width, sized.image_height]).toEqual([1200, 630]);
        expect(sized.image).not.toBeNull();
        // a real /favicon.ico is the fallback icon
        expect(sized.favicon_url ?? "").toContain("favicon.ico");
        for (const path of ["/svg-hero", "/private-hero", "/not-image-hero"]) {
          const c = await card(path);
          if (c === null) {
            throw new Error(`no card for ${path}`);
          }
          expect([c.image, c.image_width], path).toEqual([null, null]);
        }
      } finally {
        s.stop();
        await db.close();
      }
    },
    60_000,
  );

  test(
    "batch and sign answer per url and check their caps",
    async () => {
      const db = await TestDb.create();
      if (db === null) {
        return;
      }
      const s = site();
      try {
        const eng = await db.space("ENG", [[person(ANA), 3]]);
        const page = await db.page(eng, "Runbook", "Restart the pump first.");
        const ana = await db.caller(ANA, RW);
        const internal = `/d/${page}`;
        const urls = [
          "http://site.example.com/article",
          internal,
          "http://site.example.com/article",
          "http://127.0.0.1/",
          "/app/chat",
        ];
        const out = await batchWith(db.state, ana, s.policy(), urls);
        expect(out.previews.size).toBe(4);
        const webCard = out.previews.get("http://site.example.com/article");
        expect(webCard?.title).toBe("Launch notes");
        const doc = out.previews.get(internal);
        expect([doc?.title, doc?.page_id]).toEqual(["Runbook", page]);
        expect(out.previews.get("http://127.0.0.1/")).toBeNull();
        expect(out.previews.get("/app/chat")).toBeNull();
        const many = Array.from({ length: 21 }, (_, n) => `http://site.example.com/${n}`);
        await failure(batchWith(db.state, ana, s.policy(), many));

        const signed = await signAll(db.state, ["https://cdn.example.com/a.png", "http://10.0.0.1/a.png"]);
        expect((signed.urls.get("https://cdn.example.com/a.png") ?? "").startsWith(IMAGE_PATH)).toBe(true);
        expect(signed.urls.get("http://10.0.0.1/a.png")).toBeNull();
        const over = Array.from({ length: MAX_BATCH + 1 }, () => "https://cdn.example.com/a.png");
        await failure(signAll(db.state, over));

        let [status, body] = await db.call(
          user(ANA, RW),
          post("/api/v1/docs/unfurl/sign", { urls: ["https://cdn.example.com/a.png"] }),
        );
        expect(status).toBe(200);
        const path = body.urls["https://cdn.example.com/a.png"] as string;
        expect(typeof path).toBe("string");
        [status, body] = await db.call(
          user(ANA, RW),
          post("/api/v1/docs/unfurl/batch", { urls: [internal, "/app/chat"] }),
        );
        expect(status).toBe(200);
        expect(body.previews[internal].title).toBe("Runbook");
        expect(body.previews["/app/chat"]).toBeNull();
        [status] = await db.call(user(ANA, []), post("/api/v1/docs/unfurl/batch", { urls: [] }));
        expect(status).toBe(403);

        const forged = path.replace("cdn.example.com", "cdn.example.org");
        const response = await db.respond(user(ANA, RW), new Request(`http://localhost${forged}`));
        expect(response.status).toBe(404);
      } finally {
        s.stop();
        await db.close();
      }
    },
    60_000,
  );

  // Not a Rust test. `timeout_at` dropped an internal read at the batch deadline.
  // axum dropped the handler when its client went away.
  // Both cancel the reads here, and the statements stop on the server.
  // Public fetches were spawned in Rust, so they run on.
  // A table lock holds every read of the page until it is cancelled.
  test(
    "the batch deadline and a gone client cancel internal reads",
    async () => {
      const db = await TestDb.create();
      if (db === null) {
        return;
      }
      const s = site();
      const holder = await db.state.db().sql.reserve();
      try {
        const eng = await db.space("ENG", [[person(ANA), 3]]);
        const page = await db.page(eng, "Runbook", "Restart the pump first.");
        const ana = await db.caller(ANA, RW);
        const internal = `/d/${page}`;
        const sql = db.state.db().sql;
        const waiting = async (): Promise<number> => {
          const [row] = await sql.unsafe<{ n: number }[]>(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
          );
          return row?.n ?? 0;
        };
        const settled = async (): Promise<number> => {
          for (let i = 0; i < 40 && (await waiting()) > 0; i++) await Bun.sleep(50);
          return await waiting();
        };
        await holder.unsafe("BEGIN");
        await holder.unsafe("LOCK TABLE omz.docs_pages IN ACCESS EXCLUSIVE MODE");

        const gone = new AbortController();
        setTimeout(() => gone.abort(new Error("client gone")), 300);
        let started = performance.now();
        const out = await batchWith(db.state, ana, s.policy(), [internal, "http://site.example.com/article"], gone.signal);
        expect(performance.now() - started).toBeLessThan(3_000);
        expect(out.previews.get(internal)).toBeNull();
        expect(await settled()).toBe(0);

        started = performance.now();
        const late = await batchWith(db.state, ana, s.policy(), [internal]);
        const took = performance.now() - started;
        expect(took).toBeGreaterThanOrEqual(5_400);
        expect(took).toBeLessThan(8_000);
        expect(late.previews.get(internal)).toBeNull();
        expect(await settled()).toBe(0);

        const one404 = new AbortController();
        setTimeout(() => one404.abort(new Error("client gone")), 200);
        let reason: unknown = null;
        try {
          await one(db.state, ana, s.policy(), internal, one404.signal);
        } catch (error) {
          reason = error;
        }
        expect(String(reason)).toContain("client gone");
        expect(await settled()).toBe(0);

        await holder.unsafe("ROLLBACK");
        // The public page fetched for the gone client ran on and warmed the cache.
        expect(s.counts.pages).toBe(1);
        const warm = await one(db.state, ana, s.policy(), "http://site.example.com/article");
        expect(warm?.title).toBe("Launch notes");
        expect(s.counts.pages).toBe(1);
        const read = await one(db.state, ana, s.policy(), internal);
        expect(read?.title).toBe("Runbook");

        // A gone client's image fetch stops and is not remembered as a failure.
        const slow = query(sign.proxied(await sign.key(db.state), "http://site.example.com/slow.png"));
        const leaving = new AbortController();
        setTimeout(() => leaving.abort(new Error("client gone")), 200);
        started = performance.now();
        let dropped: unknown = null;
        try {
          await imageWith(db.state, ana, s.policy(), slow, 300, leaving.signal);
        } catch (error) {
          dropped = error;
        }
        expect(String(dropped)).toContain("client gone");
        expect(performance.now() - started).toBeLessThan(3_000);
        const served = await imageWith(db.state, ana, s.policy(), slow, 300);
        expect([served.mime(), s.counts.slow]).toEqual(["image/png", 2]);
      } finally {
        await holder.unsafe("ROLLBACK").catch(() => undefined);
        holder.release();
        s.stop();
        await db.close();
      }
    },
    60_000,
  );

  // Not a Rust test. `UrlsIn.urls` is a required `Vec<String>`, with no `Option` and no `#[serde(default)]`.
  // A missing or null list is the Json extractor's 422.
  // Every card key is present, since no field has `skip_serializing_if`.
  test(
    "the batch body needs its urls and cards carry every key",
    async () => {
      const db = await TestDb.create();
      if (db === null) {
        return;
      }
      try {
        const eng = await db.space("ENG", [[person(ANA), 3]]);
        const page = await db.page(eng, "Runbook", "");
        for (const body of [{}, { urls: null }, { urls: [1] }]) {
          const [status] = await db.call(user(ANA, RW), post("/api/v1/docs/unfurl/batch", body));
          expect([JSON.stringify(body), status]).toEqual([JSON.stringify(body), 422]);
        }
        const [status, out] = await db.call(user(ANA, RW), post("/api/v1/docs/unfurl/batch", { urls: [`/d/${page}`] }));
        expect(status).toBe(200);
        const card = out.previews[`/d/${page}`] as Record<string, unknown>;
        expect(Object.keys(card)).toEqual([
          "url",
          "canonical_url",
          "provider",
          "provider_label",
          "kind",
          "title",
          "summary",
          "image",
          "favicon_url",
          "image_width",
          "image_height",
          "site_name",
          "fetched_at",
          "restricted",
          "page_id",
        ]);
        expect([card["summary"], card["image"], card["image_width"], card["page_id"]]).toEqual([null, null, null, page]);

      } finally {
        await db.close();
      }
    },
    60_000,
  );

  // Not a Rust test. serde_urlencoded refuses a repeated scalar key.
  // So axum's Query answered 400 for `UnfurlQuery.url`, `ImageQuery.u` or `ImageQuery.sig` given twice.
  // Core `queryParams` reads the raw URL to see the repeats.
  test(
    "queries refuse repeated keys",
    async () => {
      const db = await TestDb.create();
      if (db === null) {
        return;
      }
      try {
        const eng = await db.space("ENG", [[person(ANA), 3]]);
        const page = await db.page(eng, "Runbook", "");
        for (const path of [
          `/api/v1/docs/unfurl?url=/d/${page}&url=/app/chat`,
          "/api/v1/docs/unfurl/image?u=a&u=b&sig=c",
          "/api/v1/docs/unfurl/image?u=a&sig=b&sig=c",
        ]) {
          const response = await db.respond(user(ANA, RW), new Request(`http://localhost${path}`));
          const body = (await response.json()) as { error: { code: string } };
          expect([path, response.status, body.error.code]).toEqual([path, 400, "bad_request"]);
        }
      } finally {
        await db.close();
      }
    },
    60_000,
  );

  test("proxied images are inert", async () => {
    const image = await Image.fromBytes(png(4, 4));
    if (image === null) {
      throw new Error("not an image");
    }
    const response = imageReply(image);
    const headers = response.headers;
    expect(headers.get("content-type")).toBe("image/png");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(await Image.fromBytes(new TextEncoder().encode("<svg/>"))).toBeNull();
  });
});
