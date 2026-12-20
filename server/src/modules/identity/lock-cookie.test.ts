import { expect, test } from "bun:test";

import { Config } from "../../core/index.ts";
import {
  LOCK_COOKIE,
  clearLockCookie,
  issueLockCookie,
  lockedReturn,
  withLockCookie,
  rotateLockSecret,
  stripLockCookie,
  verifyLockCookie,
} from "./lock-cookie.ts";
import { setPublicUrl } from "./bootstrap.ts";
import { finish } from "./flows.ts";
import { TempDb, state } from "./testing.ts";

const USER = "0190a000-0000-7000-8000-000000000001";

/// The cookie's `name=value` pair from a `Set-Cookie` value.
function pair(setCookie: string | undefined): string {
  return (setCookie ?? "").split(";")[0] ?? "";
}

test("a lock cookie is signed for the domain and its subdomains, and only the server can make one", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const config = Config.default();
  config.domain = "omz.example.com";
  const st = await state(config, db);
  const now = Date.parse("2026-12-21T07:00:00Z");

  const made = await issueLockCookie(st, USER, now);
  expect(made).toContain("; Domain=omz.example.com; Path=/;");
  expect(made).toContain("HttpOnly; Secure; SameSite=Lax");
  const cookie = pair(made);
  expect(await verifyLockCookie(st, `a=1; ${cookie}; b=2`, now)).toBe(USER);

  // Expired, forged, cut short or missing: refused.
  expect(await verifyLockCookie(st, cookie, now + 31 * 24 * 3600 * 1000)).toBeUndefined();
  const [name, value] = cookie.split("=", 2) as [string, string];
  const parts = value.split(".");
  const forgedUser = `${name}=${[parts[0], parts[1], Buffer.from("someone-else").toString("base64url"), parts[3]].join(".")}`;
  expect(await verifyLockCookie(st, forgedUser, now)).toBeUndefined();
  const longer = `${name}=${[parts[0], String(Number(parts[1]) + 1000), parts[2], parts[3]].join(".")}`;
  expect(await verifyLockCookie(st, longer, now)).toBeUndefined();
  expect(await verifyLockCookie(st, `${name}=${parts.slice(0, 3).join(".")}`, now)).toBeUndefined();
  expect(await verifyLockCookie(st, "other=1", now)).toBeUndefined();
  expect(await verifyLockCookie(st, null, now)).toBeUndefined();

  // A new secret ends every cookie made before.
  await rotateLockSecret(st.db().sql);
  expect(await verifyLockCookie(st, cookie, now)).toBeUndefined();

  expect(await clearLockCookie(st)).toBe(`${LOCK_COOKIE}=; Domain=omz.example.com; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
});

test("a server without a domain makes no lock cookie", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await state(Config.default(), db);
  expect(await issueLockCookie(st, USER)).toBeUndefined();
  expect(await clearLockCookie(st)).toBeUndefined();
});

test("the lock cookie is taken out before a request reaches a service", () => {
  expect(stripLockCookie(`a=1; ${LOCK_COOKIE}=v1.x.y.z; b=2`)).toBe("a=1; b=2");
  expect(stripLockCookie(`${LOCK_COOKIE}=v1.x.y.z`)).toBeUndefined();
  expect(stripLockCookie("omz_lockx=1; a=2")).toBe("omz_lockx=1; a=2");
  expect(stripLockCookie(null)).toBeUndefined();
});

test("a locked sign-in returns only to the app or to an https host of the domain", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const config = Config.default();
  config.domain = "omz.example.com";
  const st = await state(config, db);
  expect(await lockedReturn(st, "/tasks?x=1")).toBe("/tasks?x=1");
  expect(await lockedReturn(st, "https://chat.omz.example.com/#narrow")).toBe("https://chat.omz.example.com/#narrow");
  expect(await lockedReturn(st, "https://omz.example.com:8443/x")).toBe("https://omz.example.com:8443/x");
  expect(await lockedReturn(st, "https://evil.example.com/")).toBeUndefined();
  expect(await lockedReturn(st, "https://omz.example.com.evil.test/")).toBeUndefined();
  expect(await lockedReturn(st, "http://chat.omz.example.com/")).toBeUndefined();
  expect(await lockedReturn(st, "https://a@chat.omz.example.com/")).toBeUndefined();
  expect(await lockedReturn(st, "//evil.test/")).toBeUndefined();
  expect(await lockedReturn(st, "javascript:alert(1)")).toBeUndefined();
  expect(await lockedReturn(st, undefined)).toBeUndefined();
});

test("a locked sign-in that returns to a service host lands there with the session and the lock cookie", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const config = Config.default();
  config.domain = "omz.example.com";
  const st = await state(config, db);
  const back = await lockedReturn(st, "https://erp.omz.example.com/x?y=1");
  const answer = await withLockCookie(st, await finish(st, { kind: "Login", returnTo: back }, { kind: "SignedIn", user: USER }), USER);
  expect(answer.status).toBe(303);
  expect(answer.headers.get("location")).toBe("https://erp.omz.example.com/x?y=1");
  const cookies = answer.headers.getSetCookie();
  expect(cookies.map((cookie) => cookie.split("=", 1)[0])).toEqual(["omz_session", LOCK_COOKIE]);
  expect(await verifyLockCookie(st, pair(cookies[1]))).toBe(USER);

  // A failed sign-in gets no lock cookie.
  const failed = await withLockCookie(st, await finish(st, { kind: "Login", returnTo: back }, { kind: "Failed", error: "access_denied" }), USER);
  expect(failed.headers.getSetCookie()).toEqual([]);
});

test("the lock follows a domain set while the server runs, through the stored public address", async () => {
  await using db = await TempDb.create();
  if (db === null) return;
  const st = await state(Config.default(), db);
  expect(await issueLockCookie(st, USER)).toBeUndefined();
  // Setup stores the new public address when the domain changes; no restart.
  await setPublicUrl(st, "https://work.example.com");
  expect(await issueLockCookie(st, USER)).toContain("; Domain=work.example.com;");
  // An IP address is no domain.
  await setPublicUrl(st, "https://198.51.100.1:7443");
  expect(await issueLockCookie(st, USER)).toBeUndefined();
});
