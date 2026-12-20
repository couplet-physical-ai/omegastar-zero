import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { Policy } from "./fetch.ts";
import type { Icon } from "./html.ts";
import { Budget, type WebPreview, dimension, iconScore, kind, namesDomain, preview, sameSite, side } from "./web.ts";

function icon(rel: string, href: string, sizes: string, k: string): Icon {
  return { rel: rel.split(/\s+/).filter((t) => t !== ""), href, sizes, kind: k };
}

function score(i: Icon): number {
  const s = iconScore(i);
  if (s === null) throw new Error("unusable");
  return s;
}

describe("unfurl web", () => {
  test("icons rank touch then sized then png and never svg", () => {
    const touch = score(icon("apple-touch-icon", "/t.png", "", ""));
    const sized = score(icon("icon", "/f.png", "64x64", ""));
    const plain = score(icon("icon", "/f.png", "", ""));
    const ico = score(icon("icon", "/f.ico", "", ""));
    const huge = score(icon("icon", "/f.ico", "512x512", ""));
    expect(touch > sized && sized > plain && plain > huge && huge > ico).toBe(true);
    expect(iconScore(icon("icon", "/f.svg?v=1", "", ""))).toBeNull();
    expect(iconScore(icon("icon", "/f", "", "image/svg+xml"))).toBeNull();
    expect(iconScore(icon("icon", "data:image/png;base64,AA", "", ""))).toBeNull();
    expect(side("16x32")).toBe(16);
    expect(side("any")).toBeNull();
  });

  test("sizes kinds and sites are checked", () => {
    expect(dimension(" 1200px ")).toBe(1200);
    expect(dimension("0")).toBeNull();
    expect(dimension("20001")).toBeNull();
    expect(dimension("12.5")).toBeNull();
    expect(dimension(null)).toBeNull();
    expect(kind("Video.Movie")).toBe("video");
    expect(kind("blog")).toBe("article");
    expect(kind("profile")).toBe("profile");
    expect(kind(null)).toBe("website");
    expect(sameSite("docs.example.com", "example.com")).toBe(true);
    expect(sameSite("badexample.com", "example.com")).toBe(false);
    expect(namesDomain("WWW.example.com", "example.com")).toBe(true);
    expect(namesDomain("Example", "example.com")).toBe(false);
  });
});

// Not Rust tests: previews built from a local site through the pinned fetcher.
// The Rust crate checks these in its database tests of the card routes.

function png(width: number, height: number): Uint8Array {
  const out = new Uint8Array(33);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(out.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  out.set([8, 6, 0, 0, 0], 24);
  return out;
}

const HEAD = `<html><head><title>Fallback</title><meta property="og:title" content="Hello &amp; welcome">
<meta property="og:description" content="A page"><meta property="og:site_name" content="Example">
<meta property="og:type" content="article"><link rel="canonical" href="/canonical"></head><body>`;

const html = (body: string): Response => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });

const ROUTES: Record<string, () => Response> = {
  "/page": () => html(HEAD),
  "/untitled": () => html("<html><head></head>"),
  "/article": () =>
    html(`<html><head><title>Fallback</title>
<meta property="og:title" content="Launch notes"><meta property="og:description" content="What shipped">
<meta property="og:image" content="/hero.png"><link rel="icon" href="/icon.png" sizes="32x32">
<meta property="og:site_name" content="site.example.com"></head>`),
  "/sized": () =>
    html(`<head><title>Sized</title><meta property="og:image" content="http://img.example.com/x.png">
<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"></head>`),
  "/svg-hero": () => html(`<head><title>Vector</title><meta property="og:image" content="/logo.svg"></head>`),
  "/private-hero": () =>
    html(`<head><title>Private</title><meta property="og:image" content="http://private.example.com/a.png"></head>`),
  "/not-image-hero": () => html(`<head><title>Liar</title><meta property="og:image" content="/fake.png"></head>`),
  "/challenge": () => html("<head><title>Just a moment...</title></head>"),
  "/login": () => html("<head><title>Welcome</title></head>"),
  "/same-title": () =>
    html(`<head><title>Same</title><meta name="description" content="SAME"><link rel="canonical" href="https://elsewhere.example.org/x"></head>`),
  "/hero.png": () => new Response(png(4, 3), { headers: { "content-type": "image/png" } }),
  "/fake.png": () => new Response("not an image", { headers: { "content-type": "image/png" } }),
  "/favicon.ico": () =>
    new Response(new Uint8Array([0, 0, 1, 0, 1, 0, 16, 16]), { headers: { "content-type": "image/x-icon" } }),
};

let server: ReturnType<typeof Bun.serve> | null = null;
let local: Policy = { kind: "Public" };

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const route = ROUTES[new URL(req.url).pathname];
      return route === undefined ? new Response("", { status: 404 }) : route();
    },
  });
  local = {
    kind: "LoopbackForTests",
    port: server.port ?? 0,
    resolve: (host) => (host === "private.example.com" ? ["10.0.0.1"] : ["127.0.0.1"]),
  };
});

afterAll(() => {
  server?.stop(true);
});

function get(path: string, host = "site.example.com"): Promise<WebPreview | null> {
  return preview(local, `http://${host}${path}`, [], Budget.page());
}

describe("unfurl web previews", () => {
  test("a page gives its open graph card", async () => {
    const card = await get("/page", "www.site.example.com");
    expect(card).not.toBeNull();
    expect(card?.title).toBe("Hello & welcome");
    expect(card?.summary).toBe("A page");
    expect(card?.site_name).toBe("Example");
    expect(card?.kind).toBe("article");
    expect(card?.domain).toBe("site.example.com");
    expect(card?.canonical_url).toBe("http://www.site.example.com/canonical");
    expect(card?.fetched_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
    expect(await get("/untitled")).toBeNull();
    expect(await get("/missing")).toBeNull();
    expect(await get("/challenge")).toBeNull();
    expect(await get("/login")).toBeNull();
  });

  test("images are probed for their size and icons are picked", async () => {
    const article = await get("/article");
    expect(article?.image).toBe("http://site.example.com/hero.png");
    expect([article?.image_width, article?.image_height]).toEqual([4, 3]);
    expect(article?.favicon).toBe("http://site.example.com/icon.png");
    expect(article?.site_name).toBeNull();
    const sized = await get("/sized");
    expect([sized?.image, sized?.image_width, sized?.image_height]).toEqual(["http://img.example.com/x.png", 1200, 630]);
    expect(sized?.favicon).toBe("http://site.example.com/favicon.ico");
    expect((await get("/svg-hero"))?.image).toBeNull();
    expect((await get("/private-hero"))?.image).toBeNull();
    expect((await get("/not-image-hero"))?.image).toBeNull();
    const same = await get("/same-title");
    expect(same?.summary).toBeNull();
    expect(same?.canonical_url).toBe("http://site.example.com/same-title");
  });

  test("probes need enough of the page budget", () => {
    expect(new Budget(performance.now() + 700, 2_000).probeUntil()).toBeNull();
    const full = (new Budget(performance.now() + 5_000, 2_000).probeUntil() ?? 0) - performance.now();
    expect(full > 1_900 && full <= 2_000).toBe(true);
    const short = (new Budget(performance.now() + 1_000, 2_000).probeUntil() ?? 0) - performance.now();
    expect(short > 900 && short <= 1_000).toBe(true);
  });
});
