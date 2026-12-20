import { expect, test } from "bun:test";

import { Config, settings } from "../../core/index.ts";
import { PUBLIC_URL_SETTING } from "./bootstrap.ts";
import { forgetLock, writeLock } from "./lock.ts";
import { app, state, TempDb } from "./testing.ts";

const NAVIGATE = { "sec-fetch-mode": "navigate", accept: "text/html,application/xhtml+xml" };

/// A started Google sign-in's state.
async function started(routes: ReturnType<typeof app>): Promise<string> {
  const start = await routes.request("/api/auth/google/start");
  return new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
}

function retryCookie(response: Response): string | undefined {
  return response.headers.getSetCookie().find((cookie) => cookie.startsWith("omz_login_retry="));
}

for (const locked of [false, true]) {
  test(`a browser that sends the same sign-in twice lands back in the app, not on JSON (lock ${locked ? "on" : "off"})`, async () => {
    await using db = await TempDb.create();
    if (db === null) return;
    const config = Config.default();
    config.domain = "work.example.com";
    const st = await state(config, db);
    const sql = st.db().sql;
    await settings.set(sql, PUBLIC_URL_SETTING, "https://work.example.com");
    await writeLock(sql, { enabled: locked, domains: ["work.example.com"] });
    forgetLock();
    try {
      const routes = app(st);
      const loginState = await started(routes);
      // Two navigations to the same callback at once: one takes the sign-in, the other finds it used.
      const url = `/api/auth/callback?state=${loginState}&error=access_denied`;
      const both = await Promise.all([routes.request(url, { headers: NAVIGATE }), routes.request(url, { headers: NAVIGATE })]);
      expect(both.map((response) => response.status)).toEqual([303, 303]);
      const loser = both.find((response) => retryCookie(response) !== undefined);
      expect(loser?.headers.get("location")).toBe("/");
      expect(loser?.headers.get("cache-control")).toBe("no-store");
      expect(retryCookie(loser ?? new Response())).toBe("omz_login_retry=1; Path=/api/auth/callback; Max-Age=60; HttpOnly; Secure; SameSite=Lax");

      // A second miss soon after ends: the sign-in error, not another round.
      const again = await routes.request(url, { headers: { ...NAVIGATE, cookie: "omz_login_retry=1" } });
      expect(retryCookie(again)).toBe("omz_login_retry=; Path=/api/auth/callback; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
      if (locked) {
        expect(again.status).toBe(400);
        const text = await again.text();
        expect(text).toContain(`<a href="/api/auth/google/start">Sign in again</a>`);
        expect(text.toLowerCase()).not.toMatch(/omegastar|zero/);
      } else {
        expect([again.status, again.headers.get("location")]).toEqual([303, "/?login_error=invalid_login_state"]);
      }

      // An API caller still gets the JSON error, as before.
      const api = await routes.request(url, { headers: { accept: "application/json" } });
      expect(api.status).toBe(400);
      expect(((await api.json()) as { error: { code: string } }).error.code).toBe("invalid_login_state");
    } finally {
      forgetLock();
    }
  });
}
