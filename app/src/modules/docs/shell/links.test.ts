// @vitest-environment jsdom
// Every link form Docs and the shell generate passes the editor's one link rule (a refused link loses its anchor)
// and reads back as the same place; page links open in Omega Star, others outside it.

import { describe, expect, it, vi } from "vitest";
import { linkAllowed } from "../schema/url";
import { appLink, parseDeepLink, webLink, type DeepLink } from "../host/deepLink";
import { docsRef } from "./nav";
import { docsShortLink, docsWebLink, docsWebLinkFor } from "./links";

const outside = vi.hoisted(() => vi.fn());
vi.mock("../host/shell", async (orig) => ({ ...(await orig<object>()), openOutside: outside }));

const PG = "0190a000-0000-7000-8000-00000000000a";
const T = "0190a000-0000-7000-8000-0000000000f1";

const docsForms = (): DeepLink[] => [
  { kind: "page", page: docsRef.home() },
  { kind: "page", page: docsRef.space("ENG") },
  { kind: "page", page: docsRef.space("~ada") },
  { kind: "page", page: docsRef.page("ENG", PG) },
  { kind: "page", page: docsRef.page("_", PG) },
  { kind: "page", page: docsRef.page("~ada", PG, "h-h1aaaaaaaa") },
  { kind: "page", page: docsRef.page("ENG", PG, "b-p1aaaaaaaa") },
  { kind: "page", page: { kind: "docs.page", params: { ds: "ENG", pg: PG, t: T } } },
  { kind: "page", page: { kind: "docs.search", params: { q: "boiler valve" } } },
  { kind: "page", page: { kind: "docs.trash" } },
];

describe("links Docs generates", () => {
  it("every https and omegastar:// form passes linkAllowed and parses back to the same place", () => {
    const server = "https://docs.example.com";
    const all = [
      ...docsForms().flatMap((l) => [appLink(l), webLink(l, server)]),
      docsWebLink("ENG", PG),
      docsWebLink("~ada", PG, "h-h1aaaaaaaa"),
      docsWebLink("ENG", PG, "b-p1aaaaaaaa"),
      docsWebLinkFor({ kind: "docs.space", params: { ds: "ENG" } }),
      docsWebLinkFor({ kind: "docs.home" }),
      docsShortLink(PG),
    ];
    for (const href of all) expect([href, linkAllowed(href)]).toEqual([href, true]);
    for (const l of docsForms().slice(0, 8)) {
      expect(parseDeepLink(`${location.origin}${appLink(l)}`)).toEqual(l);
      expect(parseDeepLink(webLink(l, server), server)).toEqual(l);
    }
  });

  const HERE = { space: "ENG", pageId: PG };
  const hostile = ["/auth/logout", "/api/v1/api-keys", "/app/../auth/logout", "/d/../auth/login?next=//host", "/app/%2e%2e/auth/logout"];

  for (const [platform, server] of [["web", "http://localhost:3000"], ["desktop", "https://docs.example.com"]] as const) {
    it(`${platform}: app routes open here, fragments scroll this page, every other path opens outside, never this window`, async () => {
      const { followLink, routeHref } = await import("../pages/page/linkRoute");
      const open = vi.fn();
      const win = vi.spyOn(window, "open").mockImplementation(() => null);
      outside.mockClear();
      const go = (href: string) => followLink(href, { server, here: HERE, open });
      const inApp: [string, object][] = [
        ...docsForms().slice(0, 8).map((l) => [appLink(l), (l as { page: object }).page] as [string, object]),
        [docsWebLink("ENG", PG, "b-p1aaaaaaaa"), { kind: "docs.page", params: { ds: "ENG", pg: PG, a: "b-p1aaaaaaaa" } }],
        [`/d/${PG}`, { kind: "docs.page", params: { ds: "_", pg: PG } }],
        [`/app/docs/ENG/${PG}#b-p1aaaaaaaa`, { kind: "docs.page", params: { ds: "ENG", pg: PG, a: "b-p1aaaaaaaa" } }],
        [`/app/docs/ENG/${PG}?t=${T}`, { kind: "docs.page", params: { ds: "ENG", pg: PG, t: T } }],
        ["#b-p1aaaaaaaa", { kind: "docs.page", params: { ds: "ENG", pg: PG, a: "b-p1aaaaaaaa" } }],
        ["#b-x", { kind: "docs.page", params: { ds: "ENG", pg: PG, a: "b-x" } }],
      ];
      for (const [href, page] of inApp) {
        open.mockClear();
        go(href);
        expect([href, open.mock.calls[0]?.[0]]).toEqual([href, page]);
      }
      expect(outside).not.toHaveBeenCalled();
      for (const href of hostile) {
        expect([href, routeHref(href, server).kind]).toEqual([href, "outside"]);
        go(href);
      }
      expect(outside.mock.calls.map((c) => c[0])).toEqual([
        `${server}/auth/logout`, `${server}/api/v1/api-keys`, `${server}/auth/logout`, `${server}/auth/login?next=//host`, `${server}/auth/logout`,
      ]);
      outside.mockClear();
      go("https://www.example.com/post");
      expect(outside).toHaveBeenCalledWith("https://www.example.com/post");
      for (const href of ["//evil.example/x", "/\\evil.example", "/app/ x", "javascript:alert(1)", "relative/path"]) {
        expect([href, routeHref(href, server).kind]).toEqual([href, "none"]);
        go(href);
      }
      go("mailto:ops@example.com");
      expect(win).toHaveBeenCalledWith("mailto:ops@example.com", "_blank", "noopener,noreferrer");
      expect(outside).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledTimes(1);
      win.mockRestore();
    });
  }

  it("the editor's shared URL cases: every link it accepts gets an explicit answer, every link it refuses goes nowhere", async () => {
    const { routeHref } = await import("../pages/page/linkRoute");
    const { LINK_SCHEMES } = await import("../schema/url");
    const cases = (await import("../schema/url-cases.json")).default as { value: string; schemes: string[]; relative?: boolean; allowed: boolean; note: string }[];
    const rows = cases.filter((c) => c.relative && c.schemes.join() === LINK_SCHEMES.join());
    expect(rows.length).toBeGreaterThan(20);
    for (const server of ["http://localhost:3000", "https://docs.example.com"]) {
      for (const c of rows) {
        expect([c.value, c.note, linkAllowed(c.value)]).toEqual([c.value, c.note, c.allowed]);
        const r = routeHref(c.value, server);
        const want = !c.allowed ? ["none"] : c.value.startsWith("#") ? ["here", "none"] : c.value.startsWith("/") ? ["app", "outside"] : ["app", "outside"];
        expect([c.value, want.includes(r.kind)]).toEqual([c.value, true]);
        if (r.kind === "outside" && c.value.startsWith("/")) expect([c.value, r.own]).toEqual([c.value, true]);
      }
    }
  });

  it("a link to the page you are on still shows its thread or anchor (the address may not change)", async () => {
    const { followLink } = await import("../pages/page/linkRoute");
    const again = vi.fn();
    const open = vi.fn();
    const here = { space: "ENG", pageId: PG, again };
    followLink(`/app/docs/ENG/${PG}?t=${T}`, { server: "http://localhost:3000", here, open });
    expect(again).toHaveBeenLastCalledWith({ ds: "ENG", pg: PG, t: T });
    followLink("#h-h1aaaaaaaa", { server: "http://localhost:3000", here, open });
    expect(again).toHaveBeenLastCalledWith({ a: "h-h1aaaaaaaa" });
    followLink(`/app/docs/ENG/0190a000-0000-7000-8000-0000000000ff`, { server: "http://localhost:3000", here, open });
    expect(again).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledTimes(3);
  });

  it("a click on a link in a document body: our paths through openLink, others never followed in this window", async () => {
    const { onDocLinkClick } = await import("../pages/page/linkRoute");
    const openLink = vi.fn();
    const on = onDocLinkClick("http://localhost:3000", openLink);
    document.body.innerHTML = `<div class="os-doc-body"><a href="/auth/logout">x</a><a href="/app/docs/ENG/${PG}">y</a></div><a href="/auth/logout" id="chrome">z</a>`;
    document.addEventListener("click", on);
    document.addEventListener("auxclick", on);
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    const click = (el: Element, init: MouseEventInit = {}) => el.dispatchEvent(new MouseEvent(init.button === 1 ? "auxclick" : "click", { bubbles: true, cancelable: true, button: 0, ...init }));
    const [bad, ours] = [...document.querySelectorAll(".os-doc-body a")];
    expect(click(bad!)).toBe(false);
    expect(openLink).toHaveBeenLastCalledWith("/auth/logout");
    expect(click(bad!, { metaKey: true })).toBe(false);
    expect(click(bad!, { button: 1 })).toBe(false);
    expect(openLink).toHaveBeenCalledTimes(3);
    expect(click(ours!)).toBe(false);
    expect(click(ours!, { metaKey: true })).toBe(true);
    expect(click(document.getElementById("chrome")!)).toBe(true);
    expect(openLink).toHaveBeenCalledTimes(4);
    document.removeEventListener("click", on);
    document.removeEventListener("auxclick", on);
    document.body.replaceChildren();
  });

  it("previews only websites and our app routes: a path on our own server is never fetched", async () => {
    const { FakeDocsServer } = await import("../data/fake");
    const { setDocsTransport } = await import("../data/store");
    const { makeServices } = await import("../pages/page/services");
    const s = new FakeDocsServer();
    setDocsTransport(s);
    const sv = makeServices(PG, "ENG", { openPage: () => {}, openLink: () => {} });
    for (const href of [...hostile, "#b-p1aaaaaaaa", `${location.origin}/auth/logout`]) expect(await sv.unfurl(href)).toBeNull();
    expect(s.calls.filter((c) => c.includes("/unfurl"))).toEqual([]);
    await sv.unfurl("https://www.example.com/post");
    await sv.unfurl(`/d/${PG}`);
    expect(s.calls.filter((c) => c.includes("/unfurl")).map(decodeURIComponent)).toEqual([
      "GET /unfurl?url=https://www.example.com/post",
      expect.stringMatching(new RegExp(`^GET /unfurl\\?url=https?://[^/]+/docs/pages/${PG}$`)),
    ]);
    setDocsTransport(null);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
