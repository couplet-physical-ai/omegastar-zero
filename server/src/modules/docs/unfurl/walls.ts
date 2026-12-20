// nollm-ignore-file: verbatim Folio port, core 1aa006b
/**
 * Pages not worth a card: identity-provider hosts and sign-in paths (login walls), and challenge, error and
 * sign-in titles.
 */

import { asciiLower } from "./html.ts";
import type { SafeUrl } from "./policy.ts";

const LOGIN_HOSTS = [
  "accounts.google.com",
  "login.microsoftonline.com",
  "login.microsoft.com",
  "login.live.com",
  "login.windows.net",
  "signin.aws.amazon.com",
  "id.atlassian.com",
  "auth.atlassian.com",
  "login.salesforce.com",
  "appleid.apple.com",
  "idmsa.apple.com",
  "login.yahoo.com",
  "sso.godaddy.com",
];
const LOGIN_HOST_SUFFIXES = [
  ".oktapreview.com",
  ".auth0.com",
  ".onelogin.com",
  ".pingone.com",
  ".pingidentity.com",
  ".duosecurity.com",
  ".cloudflareaccess.com",
  ".b2clogin.com",
  ".jumpcloud.com",
];
const LOGIN_HOST_PREFIXES = ["login.", "signin.", "sso.", "auth.", "idp.", "accounts."];
const LOGIN_PATHS = [
  "login",
  "log-in",
  "log_in",
  "signin",
  "sign-in",
  "sign_in",
  "signon",
  "sso",
  "saml",
  "saml2",
  "oauth",
  "oauth2",
  "openid",
  "sessions/new",
  "auth/login",
  "auth/signin",
  "users/sign_in",
  "user/login",
  "account/login",
  "accounts/login",
  "accounts/signin",
  "servicelogin",
  "i/flow/login",
  "signup/login",
  "authorize",
  "oauth/authorize",
  "login/oauth/authorize",
];
const LOGIN_WORDS = [
  "sign in",
  "sign-in",
  "signin",
  "sign on",
  "sign-on",
  "single sign-on",
  "log in",
  "log-in",
  "login",
  "log on",
  "sign in to continue",
  "sign in to your account",
  "log in to your account",
  "login required",
  "authentication required",
  "authorization required",
];
const BLOCKED_TITLES = [
  "access denied",
  "forbidden",
  "unauthorized",
  "unauthorised",
  "just a moment",
  "please verify you are a human",
  "are you a robot",
  "security check",
  "security checkpoint",
  "captcha",
  "robot check",
  "verifying you are human",
  "one more step",
  "request blocked",
  "blocked",
  "page not found",
  "not found",
  "error",
  "server error",
  "site not found",
  "this site can't be reached",
  "this site can’t be reached",
  "bad request",
  "service unavailable",
];
const BLOCKED_TITLE_PREFIXES = ["just a moment", "attention required", "verifying you are human"];
const ERROR_CODES = ["400", "401", "403", "404", "410", "429", "451", "500", "502", "503", "504"];
const SEPARATORS = [" - ", " – ", " — ", ": ", "|", "·", "•", "–", "—"];

/** The final URL is an identity provider or a sign-in path: a login wall, not the page that was linked. */
export function loginWall(u: SafeUrl): boolean {
  const host = u.host;
  if (LOGIN_HOSTS.includes(host) || LOGIN_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    return true;
  }
  const path = asciiLower(u.url.pathname);
  const idpHost = LOGIN_HOST_PREFIXES.some((p) => host.startsWith(p));
  return (idpHost && path === "/") || loginPath(path);
}

// `/login`, `/en-us/signin/…`, `/oauth2?…`: an optional locale segment, then a sign-in token ending the segment.
function loginPath(path: string): boolean {
  const rest = path.startsWith("/") ? path.slice(1) : path;
  const slash = rest.indexOf("/");
  const afterLocale = slash >= 0 && isLocale(rest.slice(0, slash)) ? rest.slice(slash + 1) : null;
  return [rest, afterLocale].some((r) => r !== null && startsWithToken(r));
}

function letters(r: Uint8Array): boolean {
  return r.length === 2 && r.every((c) => c >= 0x61 && c <= 0x7a);
}

function isLocale(s: string): boolean {
  const b = new TextEncoder().encode(s);
  switch (b.length) {
    case 2:
      return letters(b);
    case 5:
      return letters(b.subarray(0, 2)) && (b[2] === 0x2d || b[2] === 0x5f) && letters(b.subarray(3));
    default:
      return false;
  }
}

function startsWithToken(rest: string): boolean {
  return LOGIN_PATHS.some((t) => {
    if (!rest.startsWith(t)) return false;
    const after = rest.slice(t.length);
    return after === "" || after.startsWith("/") || after.startsWith(".") || after.startsWith("?");
  });
}

// `str::trim_matches` (or `trim_start_matches` when `both` is false) over a set of characters.
function trimChars(s: string, set: readonly string[], both = true): string {
  const cs = Array.from(s);
  let a = 0;
  let b = cs.length;
  while (a < b && set.includes(cs[a] as string)) a++;
  if (both) {
    while (b > a && set.includes(cs[b - 1] as string)) b--;
  }
  return cs.slice(a, b).join("");
}

/** Sign-in, challenge and error pages: their title is not worth a card. */
export function unusableTitle(title: string): boolean {
  const text = title.trim().split(/\s+/).join(" ").toLowerCase();
  const bare = trimChars(text, [" ", ".", "!", "?", "…"]);
  if (bare === "" || BLOCKED_TITLES.includes(bare) || errorTitle(bare)) {
    return true;
  }
  if (BLOCKED_TITLE_PREFIXES.some((p) => bare.startsWith(p)) || loginLead(bare)) {
    return true;
  }
  return LOGIN_WORDS.includes(bare) || parts(bare).some((p) => LOGIN_WORDS.includes(p));
}

// `Sign in | Acme`, `Acme – Log in`: the pieces a title separator splits.
function parts(t: string): string[] {
  const joined = SEPARATORS.reduce((s, sep) => s.replaceAll(sep, "\u{1}"), t);
  return joined
    .split("\u{1}")
    .map((p) => trimChars(p, [" ", ".", "!"]))
    .filter((p) => p !== "");
}

// `404`, `Error 403 - Forbidden`, `500: internal server error`.
function errorTitle(title: string): boolean {
  const t = title.startsWith("error") ? title.slice("error".length).trimStart() : title;
  const code = ERROR_CODES.find((c) => t.startsWith(c));
  if (code === undefined) return false;
  const rest = trimChars(t.slice(code.length), [" ", "-", ":", "–", "|"], false);
  return rest === "" || BLOCKED_TITLES.includes(rest) || rest === "internal server error" || rest === "bad gateway";
}

// `Sign in to Acme`, `Log in with Google`.
function loginLead(t: string): boolean {
  const prefix = ["sign in ", "sign-in ", "signin ", "log in ", "log-in ", "login "].find((p) => t.startsWith(p));
  if (prefix === undefined) return false;
  const a = t.slice(prefix.length);
  return a.startsWith("to ") || a.startsWith("with ") || a === "to" || a === "with";
}
