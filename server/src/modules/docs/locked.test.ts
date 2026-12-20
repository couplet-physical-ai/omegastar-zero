// Docs under the Google-only sign-in lock. Docs serves no page to anonymous callers of its own.
// While the lock is on, the server's gate answers every anonymous request before docs sees it.
// An API call gets a bare 401. A browser navigation goes to Google sign-in. Nothing in the answer names the product.
// With the lock off, docs answers anonymous callers as before: 403 `docs_verified_required`.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";

import { forgetLock, writeLock } from "../identity/lock.ts";
import { router } from "../../server/router.ts";
import { ANA, TestDb, person } from "./m3/search/fixture.ts";

const LOCKED_SIGN_IN = "/api/auth/google/start";

// Every anonymous surface docs has: page and space reads, the live socket, search, link previews and the image proxy.
function surfaces(page: string): [method: string, path: string][] {
  return [
    ["GET", `/api/v1/docs/pages/${page}`],
    ["GET", `/api/v1/docs/pages/${page}/state`],
    ["GET", `/api/v1/docs/pages/${page}/ws`],
    ["GET", `/api/v1/docs/pages/${page}/export?format=markdown`],
    ["GET", "/api/v1/docs/spaces"],
    ["GET", "/api/v1/docs/recent"],
    ["GET", "/api/v1/docs/search?q=x"],
    ["GET", "/api/v1/docs/unfurl?url=https%3A%2F%2Fexample.org%2F"],
    ["GET", "/api/v1/docs/unfurl/image?u=https%3A%2F%2Fexample.org%2Fa.png&sig=x"],
    ["POST", "/api/v1/docs/unfurl/sign"],
    ["POST", `/api/v1/docs/pages/${page}/access-requests`],
  ];
}

// One database serves the whole file: making and dropping one is most of this file's time.
let shared: { db: TestDb; page: string } | null = null;

beforeAll(async () => {
  const db = await TestDb.create();
  if (db === null) return;
  const space = await db.space("ENG", [[person(ANA), 3]]);
  const page = await db.page(space, "Plan", "the plan");
  // Docs is off by default until an admin enables it: these calls reach an enabled module.
  db.state.module("docs")?.setStateInMemory("enabled");
  shared = { db, page };
});

afterAll(async () => {
  forgetLock();
  await shared?.db.close();
});

async function withDocs(f: (db: TestDb, page: string) => Promise<void>): Promise<void> {
  if (shared === null) return;
  await f(shared.db, shared.page);
}

function anonymous(method: string, path: string, browser: boolean): Request {
  const headers: Record<string, string> = browser
    ? { accept: "text/html", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }
    : { accept: "application/json" };
  if (method !== "GET") headers["content-type"] = "application/json";
  return new Request(`http://localhost${path}`, { method, headers, body: method === "GET" ? undefined : "{}" });
}

afterEach(() => forgetLock());

test("while the lock is on, every anonymous docs call gets a bare 401 or goes to Google sign-in", async () => {
  await withDocs(async (db, page) => {
    await writeLock(db.state.db().sql, { enabled: true, domains: ["example.org"] });
    const app = router(db.state);
    for (const [method, path] of surfaces(page)) {
      const api = await app.fetch(anonymous(method, path, false));
      const body = await api.text();
      expect([path, api.status, body]).toEqual([path, 401, ""]);
      if (method !== "GET") continue;
      const nav = await app.fetch(anonymous(method, path, true));
      const text = await nav.text();
      const toGoogle = nav.status === 303 && (nav.headers.get("location") ?? "").startsWith(`${LOCKED_SIGN_IN}?`);
      expect([path, nav.status === 401 || toGoogle]).toEqual([
        path,
        true,
      ]);
      expect(text).not.toContain("docs_verified_required");
      expect(text.toLowerCase()).not.toContain("omegastar");
    }
  });
});

test("with the lock off, docs refuses anonymous callers as before", async () => {
  await withDocs(async (db, page) => {
    await writeLock(db.state.db().sql, { enabled: false, domains: [] });
    const app = router(db.state);
    const res = await app.fetch(anonymous("GET", `/api/v1/docs/pages/${page}`, false));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("docs_verified_required");
  });
});
