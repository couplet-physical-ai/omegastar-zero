// @vitest-environment node

// The web transport against a running app.
// Two clients join one page through `${DOCS_LIVE_ORIGIN}/api/v1/docs` with browserSocket, the socket of the web build.
// Point it at `bun run dev`, whose /api proxy has ws: true, in front of the daemon.
// Without a daemon, use the dev room server of the editor:
//   node src/modules/docs/editor/dev/server.mjs
//   OMZ_DEV_API=http://127.0.0.1:5379 bun run dev
//   DOCS_LIVE_ORIGIN=http://127.0.0.1:5173 bunx vitest run src/modules/docs/data/transport.live.test.ts

import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveProvider } from "./live";
import { browserSocket } from "./transport";

const ORIGIN = process.env.DOCS_LIVE_ORIGIN ?? "";

const write = (d: Y.Doc, t: string) => {
  const p = new Y.XmlElement("paragraph");
  p.insert(0, [new Y.XmlText(t)]);
  d.getXmlFragment("default").push([p]);
};
const text = (d: Y.Doc) => d.getXmlFragment("default").toString();
const until = async (ok: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  return ok();
};

describe.skipIf(!ORIGIN)("the web transport through the dev server", () => {
  let a: LiveProvider;
  let b: LiveProvider;
  beforeEach(() => {
    const url = new URL(ORIGIN);
    vi.stubGlobal("location", { protocol: url.protocol, host: url.host });
    const pageId = process.env.DOCS_LIVE_PAGE ?? crypto.randomUUID();
    const connect = browserSocket("/api/v1/docs");
    a = new LiveProvider(pageId, new Y.Doc(), { connect, probe: async () => null });
    b = new LiveProvider(pageId, new Y.Doc(), { connect, probe: async () => null });
  });
  afterEach(() => {
    a.destroy();
    b.destroy();
    vi.unstubAllGlobals();
  });

  it("two clients go live, see each other's edits, and each reads Saved once the server counts them", async () => {
    a.connect();
    b.connect();
    expect(await until(() => a.current.status === "live" && b.current.status === "live")).toBe(true);
    write(a.doc, "typed in a");
    write(b.doc, "typed in b");
    expect(await until(() => text(a.doc).includes("typed in b") && text(b.doc).includes("typed in a"))).toBe(true);
    expect(text(a.doc)).toBe(text(b.doc));
    expect(await until(() => a.current.saving === "saved" && b.current.saving === "saved")).toBe(true);
  });

  it("an edit made offline reaches the other client after a reconnect", async () => {
    a.connect();
    b.connect();
    expect(await until(() => a.current.status === "live" && b.current.status === "live")).toBe(true);
    b.disconnect();
    write(b.doc, "written offline");
    b.connect();
    expect(await until(() => text(a.doc).includes("written offline"))).toBe(true);
    expect(await until(() => b.current.saving === "saved")).toBe(true);
  });
});
