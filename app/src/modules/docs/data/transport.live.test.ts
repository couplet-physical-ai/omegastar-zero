// @vitest-environment node

// The web transport against a running app.
// Two clients join one page through `${DOCS_LIVE_ORIGIN}/api/v1/docs` with browserSocket, the socket of the web build.
// Point it at `bun run dev`, whose /api proxy has ws: true, in front of the daemon.
// Without a daemon, use the dev room server of the editor:
//   node src/modules/docs/editor/dev/server.mjs
//   OMZ_DEV_API=http://127.0.0.1:5379 bun run dev
//   DOCS_LIVE_ORIGIN=http://127.0.0.1:5173 bunx vitest run src/modules/docs/data/transport.live.test.ts
// Against the server's docs harness, export what it writes and run the same command:
//   OMZ_LIVE_HARNESS=/tmp/live.env bun server/src/modules/docs/room/tests/live_harness.ts
//   set -a; . /tmp/live.env; set +a; bunx vitest run src/modules/docs/data/transport.live.test.ts
// The harness also writes a session, DOCS_LIVE_SESSION, and the server's own origin, DOCS_LIVE_ALLOWED_ORIGIN.
// With them the sockets send the session cookie and that Origin, as a signed-in browser does.
// The tests then read the page back and check that the server stored the edits.

import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveProvider } from "./live";
import { browserSocket } from "./transport";

const ORIGIN = process.env.DOCS_LIVE_ORIGIN ?? "";
const SESSION = process.env.DOCS_LIVE_SESSION ?? "";
const ALLOWED_ORIGIN = process.env.DOCS_LIVE_ALLOWED_ORIGIN ?? "";
/** Above the longest wait of a test: three `until` calls of 10 s and the read back. */
const TEST_MS = 60_000;

/** Node's WebSocket takes headers in its second argument, which a browser's does not. */
type NodeSocket = new (url: string, init: { headers: Record<string, string> }) => WebSocket;

/** With a session, a socket that sends the session cookie and the allowed Origin; else the plain WebSocket. */
function signedIn(): (new (url: string) => WebSocket) | undefined {
  if (!SESSION) return undefined;
  const headers: Record<string, string> = { cookie: `omz_session=${SESSION}` };
  if (ALLOWED_ORIGIN) headers.origin = ALLOWED_ORIGIN;
  const Base = WebSocket as unknown as NodeSocket;
  return class extends Base {
    constructor(url: string) {
      super(url, { headers });
    }
  };
}

interface StoredPage {
  content_rev: number;
  content: string;
}

/** The page as the server stored it, as markdown; only with a session. */
async function stored(pageId: string): Promise<StoredPage> {
  const res = await fetch(`${ORIGIN}/api/v1/docs/pages/${encodeURIComponent(pageId)}?format=markdown`, {
    headers: { authorization: `Bearer ${SESSION}` },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as StoredPage;
}

/** Waits until the server's stored page has a new revision holding every text of `texts`. */
async function storedHas(pageId: string, texts: string[], ms = 20_000): Promise<StoredPage> {
  const end = Date.now() + ms;
  let page = await stored(pageId);
  while (!(page.content_rev > 0 && texts.every((t) => page.content.includes(t))) && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 200));
    page = await stored(pageId);
  }
  return page;
}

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
  let pageId: string;
  beforeEach(() => {
    const url = new URL(ORIGIN);
    vi.stubGlobal("location", { protocol: url.protocol, host: url.host });
    pageId = process.env.DOCS_LIVE_PAGE ?? crypto.randomUUID();
    const connect = browserSocket("/api/v1/docs", signedIn());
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
    if (SESSION) {
      const page = await storedHas(pageId, ["typed in a", "typed in b"]);
      expect(page.content_rev).toBeGreaterThan(0);
      expect(page.content).toContain("typed in a");
      expect(page.content).toContain("typed in b");
    }
  }, TEST_MS);

  it("an edit made offline reaches the other client after a reconnect", async () => {
    a.connect();
    b.connect();
    expect(await until(() => a.current.status === "live" && b.current.status === "live")).toBe(true);
    b.disconnect();
    write(b.doc, "written offline");
    b.connect();
    expect(await until(() => text(a.doc).includes("written offline"))).toBe(true);
    expect(await until(() => b.current.saving === "saved")).toBe(true);
    if (SESSION) {
      const page = await storedHas(pageId, ["written offline"]);
      expect(page.content_rev).toBeGreaterThan(0);
      expect(page.content).toContain("written offline");
    }
  }, TEST_MS);
});
