import { describe, expect, test } from "bun:test";

import { check } from "./policy.ts";
import { loginWall, unusableTitle } from "./walls.ts";

function wall(raw: string): boolean {
  const safe = check(raw, []);
  if (safe === null) throw new Error(`refused: ${raw}`);
  return loginWall(safe);
}

describe("unfurl walls", () => {
  test("login walls are identity hosts and sign in paths", () => {
    for (const raw of [
      "https://accounts.google.com/o/oauth2",
      "https://login.acme.com/",
      "https://example.com/login",
      "https://example.com/en-us/signin/x",
      "https://example.com/users/sign_in?next=/",
      "https://example.com/oauth2.php",
    ]) {
      expect([raw, wall(raw)]).toEqual([raw, true]);
    }
    for (const raw of [
      "https://login.acme.com/docs",
      "https://example.com/blog/login-tips",
      "https://example.com/loginx",
      "https://example.com/english/login",
      "https://example.com/",
    ]) {
      expect([raw, wall(raw)]).toEqual([raw, false]);
    }
  });

  test("unusable titles are sign in challenge and error pages", () => {
    for (const title of [
      "",
      "Sign in",
      "Sign in | Acme",
      "Acme – Log in",
      "Just a moment...",
      "Attention Required! | Cloudflare",
      "404",
      "Error 403 - Forbidden",
      "500: internal server error",
      "Sign in to Acme",
      "Log in with Google",
      "Access denied",
    ]) {
      expect([title, unusableTitle(title)]).toEqual([title, true]);
    }
    for (const title of ["How we sign in users", "Release notes 404 fixes", "Acme docs", "Signing in made easy"]) {
      expect([title, unusableTitle(title)]).toEqual([title, false]);
    }
  });
});
