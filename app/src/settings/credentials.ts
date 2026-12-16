import { ApiError } from "../api/client";
import type { Passkey, Security } from "../api/security";

/** Whether an action on your own sign-in methods may go ahead, and why not when it may not. */
export interface Verdict {
  allowed: boolean;
  reason: string;
}

const yes: Verdict = { allowed: true, reason: "" };
const no = (reason: string): Verdict => ({ allowed: false, reason });

export const NO_DOMAIN =
  "Passkeys need a domain. Browsers only allow them on a server reached by a name such as work.example.com, not by an IP address.";

/** Deleting a passkey must leave another way in: a password, a second passkey or a linked Google account.
 *  The server counts Google only while Google sign-in is on, and refuses with `last_credential` otherwise. */
export function canDeletePasskey(security: Security): Verdict {
  if (security.password || security.passkeys.length > 1 || security.linked.length > 0) return yes;
  return no("This passkey is your only way to sign in. Add another passkey or set a password before you delete it.");
}

/** Stopping the password needs a passkey that works today, so nobody locks themselves out. */
export function canStopPassword(security: Security): Verdict {
  if (!security.password) return no("You do not use a password.");
  if (!security.passkeys_available) return no("Passkeys need a domain, so your password is your only way to sign in.");
  if (security.passkeys.length === 0) return no("Add a passkey first, so you still have a way to sign in.");
  return yes;
}

export function canAddPasskey(security: Security): Verdict {
  return security.passkeys_available ? yes : no(NO_DOMAIN);
}

/** One line about how this person signs in now, for the top of the page. */
export function signInSummary(security: Security): string {
  const count = security.passkeys.length;
  const ways = [
    security.password ? "your password" : "",
    count === 0 ? "" : count === 1 ? "a passkey" : `${count} passkeys`,
    security.linked.includes("google") ? "Google" : "",
  ].filter(Boolean);
  if (!ways.length) return "You have no password or passkey on this account.";
  const list = ways.length > 1 ? `${ways.slice(0, -1).join(", ")} or ${ways.at(-1)}` : ways[0];
  return security.password ? `You sign in with ${list}.` : `You sign in with ${list}. You have no password.`;
}

/** Where the browser goes after adding a passkey. The web app comes back to this page. The desktop and phone apps
 *  send none: the system browser is not signed in to the app, so the server ends on a page that says to go back. */
export function passkeyReturn(native: boolean): string | null {
  return native ? null : "/settings/security";
}

/** What the browser reported after adding a passkey, from `?passkey=` on the way back. */
export function passkeyResult(code: string | null): { message: string; tone: "ok" | "error" } | null {
  if (code === "added") return { message: "Passkey added", tone: "ok" };
  if (code === "cancelled") return { message: "No passkey was added", tone: "error" };
  if (code === "wrong_account") {
    return { message: "The browser was signed in as someone else, so the passkey went to that account", tone: "error" };
  }
  if (code === "error") return { message: "The passkey was not added. Try again.", tone: "error" };
  return null;
}

/** The server's refusal when an action would leave no way in, worded for this page. */
export function lastCredentialText(failure: unknown): string | null {
  if (!(failure instanceof ApiError) || failure.code !== "last_credential") return null;
  return failure.message || "That would leave you with no way to sign in. Add another sign-in method first.";
}

/** "Added Dec 9, 2026 · Last used Dec 15, 2026". The server may not record use, so a missing
 *  date is left out rather than shown as never used. */
export function passkeyMeta(passkey: Passkey, format: (value: string | null, fallback?: string) => string): string {
  const added = passkey.created_at ? `Added ${format(passkey.created_at)}` : "";
  const used = passkey.last_used_at ? `Last used ${format(passkey.last_used_at)}` : "";
  return [added, used].filter(Boolean).join(" · ");
}

export const MIN_PASSWORD = 8;

/** Checks a new password before it goes to the server; the server still applies its own policy. */
export function passwordProblem(next: string, confirm: string, current?: string): string {
  if (!next) return "";
  if (next.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  if (current !== undefined && current && next === current) return "Choose a password different from the current one.";
  if (confirm && confirm !== next) return "The two passwords do not match.";
  return "";
}
