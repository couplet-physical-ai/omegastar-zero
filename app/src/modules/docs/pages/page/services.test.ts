// @vitest-environment jsdom
// The editor's file addresses: same-origin or null, never a third-party URL; external images signed in batches.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectError } from "../../host/connect";
import { FakeDocsServer, GRACE_ID } from "../../data/fake";
import { events, setDocsTransport } from "../../data/store";
import { resetSigned } from "../../data/images";
import { makeServices, THROTTLE_MS } from "./services";

let s: FakeDocsServer;
const tick = () => new Promise((r) => setTimeout(r, 0));
const sameOrigin = (u: string | null | undefined) => u === null || u === undefined || (u.startsWith("/") && !u.startsWith("//"));
const openers = { openPage: () => {}, openLink: () => {} };

beforeEach(() => {
  resetSigned();
  s = new FakeDocsServer();
  setDocsTransport(s);
});
afterEach(() => setDocsTransport(null));

describe("page services: files and images", () => {
  it("attachments and blobs are page routes; an external src is null until signed, then the proxy path", async () => {
    const sv = makeServices("0190a000-0000-7000-8000-000000000001", "ENG", openers, { "https://cdn.example.com/a.png": "/api/v1/docs/unfurl/image?u=a&sig=1" });
    expect(sv.fileUrl!({ attachmentId: "x1" })).toBe("/api/v1/docs/attachments/x1/content");
    expect(sv.fileUrl!({ blobId: "b1" })).toBe("/api/v1/docs/pages/0190a000-0000-7000-8000-000000000001/files/b1");
    expect(sv.fileUrl!({ src: "https://cdn.example.com/a.png" })).toBe("/api/v1/docs/unfurl/image?u=a&sig=1");
    const told = vi.fn();
    const stop = sv.subscribeFiles(told);
    const srcs = ["https://img.example.org/1.jpg", "https://img.example.org/2.jpg", "https://img.example.org/1.jpg"];
    expect(srcs.map((src) => sv.fileUrl!({ src }))).toEqual([null, null, null]);
    await tick();
    await tick();
    expect(s.calls.filter((c) => c.startsWith("POST /unfurl/sign"))).toHaveLength(1);
    expect(told).toHaveBeenCalledOnce();
    const now = srcs.map((src) => sv.fileUrl!({ src }));
    expect(now.every((u) => u?.startsWith("/api/v1/docs/unfurl/image?u="))).toBe(true);
    stop();
  });

  it("people for the editor's @: the bare person id (what a mention stores and the server resolves), the email for display", async () => {
    const hits = await makeServices("p", "ENG", openers).searchPeople!("grace");
    expect(hits).toEqual([{ id: GRACE_ID, email: "grace@example.com", name: "Grace Hopper", avatar: undefined }]);
  });

  it("the person card asks by id: that person (any case), never a stored address; an unknown id is no one", async () => {
    const sv = makeServices("p", "ENG", openers);
    expect(await sv.searchPeople!(GRACE_ID.toUpperCase())).toEqual([{ id: GRACE_ID, email: "grace@example.com", name: "Grace Hopper", avatar: undefined }]);
    expect(s.calls).toContain(`GET __root__/api/v1/people/${GRACE_ID}`);
    expect(await sv.searchPeople!("0190a000-0000-7000-8000-00000000dead")).toEqual([]);
    // Not active in Omega Star: still that person (their name), marked so the chip says nobody is told.
    s.people.set(GRACE_ID, { id: GRACE_ID, email: "grace@example.com", name: "Grace Hopper", active: false });
    expect(await sv.searchPeople!(GRACE_ID)).toEqual([{ id: GRACE_ID, email: "grace@example.com", name: "Grace Hopper", avatar: undefined, active: false }]);
  });

  it("a refused src stays null and is never asked again", async () => {
    const sv = makeServices("p", "ENG", openers);
    for (const src of ["https://10.0.0.1/x.png", "https://intranet.local/x.png"]) expect(sv.fileUrl!({ src })).toBeNull();
    await tick();
    await tick();
    for (let i = 0; i < 3; i++) {
      expect(sv.fileUrl!({ src: "https://10.0.0.1/x.png" })).toBeNull();
      await tick();
    }
    expect(s.calls.filter((c) => c.startsWith("POST /unfurl/sign"))).toHaveLength(1);
  });

  it("a server without the image proxy: external images stay null (a link row in the editor), asked once, never loaded", async () => {
    s.on("POST", /^\/unfurl\/sign$/, () => {
      throw new ConnectError({ status: 503, code: "docs_proxy_off", message: "No image proxy here", hint: "" });
    });
    const sv = makeServices("p", "ENG", openers);
    expect(sv.fileUrl!({ src: "https://img.example.org/a.jpg" })).toBeNull();
    await tick();
    await tick();
    for (const src of ["https://img.example.org/a.jpg", "https://img.example.org/b.jpg"]) expect(sv.fileUrl!({ src })).toBeNull();
    await tick();
    await tick();
    expect(s.calls.filter((c) => c.startsWith("POST /unfurl/sign"))).toHaveLength(1);
  });

  it("never hands the editor a third-party address: data:, http: junk and unfurl images all come back same-origin or null", async () => {
    const sv = makeServices("p", "ENG", openers);
    for (const src of ["data:image/png;base64,AAAA", "javascript:alert(1)", "//evil.example/x.png", "https://evil.example/x.png"]) expect(sameOrigin(sv.fileUrl!({ src }))).toBe(true);
    const card = await sv.unfurl("https://www.example.com/post");
    expect(card?.title).toBeTruthy();
    expect(sameOrigin(card?.image)).toBe(true);
    expect(sameOrigin(card?.favicon)).toBe(true);
    expect(card?.image).toMatch(/^\/api\/v1\/docs\/unfurl\/image\?u=/);
  });
});

describe("page services: what links and includes say of a page, and when they look again", () => {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const sv = () => makeServices("0190a000-0000-7000-8000-0000000000aa", "ENG", openers);
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const deny = (status: number) => {
    const send = s.request.bind(s);
    s.request = (async (m: Parameters<typeof send>[0], path: string, body?: unknown) => {
      if (m === "GET" && path.startsWith("/pages/")) throw new ConnectError({ status, code: status === 404 ? "not_found" : "error", message: "no" });
      return send(m, path, body);
    }) as typeof s.request;
  };

  it("a page you can read: its title; 404/403: no access (anyone may ask); a page this window saw go: not found; a failure rejects", async () => {
    s.addSpace("ENG", "Engineering", "edit");
    const p = s.addPage("ENG", "Runbook");
    expect(await sv().resolvePage(p.id)).toEqual({ title: "Runbook", space: "Engineering", icon: null });
    deny(404);
    expect(await sv().resolvePage(p.id)).toEqual({ noAccess: true });
    expect(await sv().getPage!(p.id)).toEqual({ noAccess: true });
    expect(await sv().resolvePage("not-a-page-id")).toBeNull();
    const stop = sv().subscribePage!(p.id, () => {});
    events.emit({ type: "page", op: "trashed", page_id: p.id });
    expect(await sv().resolvePage(p.id)).toBeNull();
    expect(await sv().getPage!(p.id)).toBeNull();
    events.emit({ type: "tree", op: "restored", page_id: p.id });
    expect(await sv().resolvePage(p.id)).toEqual({ noAccess: true });
    stop();
    deny(503);
    await expect(sv().resolvePage(p.id)).rejects.toMatchObject({ status: 503 });
    deny(0);
    await expect(sv().getPage!(p.id)).rejects.toMatchObject({ status: 0 });
  });

  it("subscribePage: content, title, access and place changes of that page (and a resync), at most once per 2 s; never others'", async () => {
    vi.useFakeTimers();
    try {
      const fn = vi.fn();
      const id = "0190a000-0000-7000-8000-0000000000bb";
      const stop = sv().subscribePage!(id, fn);
      events.emit({ type: "page", op: "content", page_id: "0190a000-0000-7000-8000-0000000000cc" });
      events.emit({ type: "page", op: "version", page_id: id });
      events.emit({ type: "comment", op: "created", page_id: id });
      expect(fn).not.toHaveBeenCalled();
      events.emit({ type: "page", op: "content", page_id: id });
      expect(fn).toHaveBeenCalledTimes(1);
      events.emit({ type: "page", op: "content", page_id: id });
      events.emit({ type: "tree", op: "renamed", page_id: id });
      expect(fn).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(THROTTLE_MS);
      expect(fn).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(THROTTLE_MS);
      events.emit({ type: "access", page_id: id });
      expect(fn).toHaveBeenCalledTimes(3);
      vi.advanceTimersByTime(THROTTLE_MS);
      events.emit({ type: "resync" });
      expect(fn).toHaveBeenCalledTimes(4);
      stop();
      vi.advanceTimersByTime(THROTTLE_MS);
      events.emit({ type: "page", op: "content", page_id: id });
      vi.advanceTimersByTime(THROTTLE_MS);
      expect(fn).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
