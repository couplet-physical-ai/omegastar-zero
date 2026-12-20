// `omzero admin …`: recovery for someone locked out. As root on the server it uses local root
// access, so it works with no admin signed in: `sudo omzero admin reset-password ada@example.com`.

import { type Auth, Client, request } from "./client.ts";
import { jsonText, sortKeys } from "../core/json.ts";
import { type Output, render } from "./render.ts";

const BEST: Auth = "Best";

// `#[derive(Subcommand)] enum AdminCommand`.
export type AdminCommand =
  // Reset someone's password and print a temporary one they change at their next sign-in
  | {
      kind: "ResetPassword";
      // The person's email
      email: string;
      // The new password; the server makes one up when not given
      password?: string;
      // Keep the password: no change needed at the next sign-in
      permanent: boolean;
    }
  // Remove all of someone's passkeys, as after a lost device; their password stays
  | {
      kind: "ClearPasskeys";
      // The person's email
      email: string;
    };

export async function run(command: AdminCommand, output: Output): Promise<void> {
  const shown = await runWith(await Client.loadFromEnv(), command, output);
  if (shown !== "") {
    process.stdout.write(`${shown}\n`);
  }
}

export async function runWith(
  client: Client,
  command: AdminCommand,
  output: Output,
): Promise<string> {
  switch (command.kind) {
    case "ResetPassword": {
      const email = command.email.trim();
      const id = await person(client, email);
      const body = { password: command.password ?? null, temporary: !command.permanent };
      const uri = `/api/v1/access/users/${id}/password`;
      const answer = await client.send(request("POST", uri, body), BEST);
      const password = getKey(answer, "password");
      const madeUp = typeof password === "string" ? password : undefined;
      if (output === "Json") return render(answer, output);
      if (madeUp !== undefined && command.permanent) {
        return `New password for ${email}: ${madeUp}`;
      }
      if (madeUp !== undefined) {
        return (
          `Temporary password for ${email}: ${madeUp}\n` +
          "They sign in with it and choose a new one; it is shown only now."
        );
      }
      return `Password of ${email} reset.`;
    }
    case "ClearPasskeys": {
      const email = command.email.trim();
      const id = await person(client, email);
      const uri = `/api/v1/access/users/${id}/passkeys`;
      const answer = await client.send(request("DELETE", uri), BEST);
      if (output === "Json") return render(answer, output);
      const removed = getKey(answer, "removed");
      return `Removed ${jsonText(sortKeys(removed === undefined ? 0 : removed))} passkeys of ${email}.`;
    }
  }
}

// The id of the account whose email is `email`, in any case.
async function person(client: Client, email: string): Promise<string> {
  const url = join(client.base, "/api/v1/access/users");
  // `query_pairs_mut().append_pair(..)`: application/x-www-form-urlencoded, as URLSearchParams.
  const query = new URLSearchParams([
    ["search", email],
    ["max", "100"],
  ]).toString();
  const uri = `${url.pathname}?${query}`;
  const found = await client.send(request("GET", uri), BEST);
  const items = getKey(found, "items");
  const user = (Array.isArray(items) ? items : []).find((candidate: unknown) => {
    const address = getKey(candidate, "email");
    return typeof address === "string" && eqIgnoreAsciiCase(address, email);
  });
  const id = user === undefined ? undefined : getKey(user, "id");
  if (typeof id !== "string") {
    throw new Error(`no account has the email ${email}`);
  }
  return id;
}

// `Url::parse(base)?.join(path)?`, with the url crate's error texts for the usual failures.
function join(base: string, path: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    throw new Error(parseErrorText(base));
  }
  try {
    return new URL(path, parsed);
  } catch {
    throw new Error("relative URL with a cannot-be-a-base base");
  }
}

// The `url::ParseError` Display text `Url::parse` gives for `input`.
function parseErrorText(input: string): string {
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(input);
  if (scheme === null) return "relative URL without a base";
  const rest = input.slice(scheme[0].length);
  const authority = /^\/\/([^/?#]*)/.exec(rest);
  if (authority !== null) {
    const hostPort = (authority[1] ?? "").replace(/^.*@/, "");
    if (hostPort === "" || hostPort.startsWith(":")) return "empty host";
    if (hostPort.startsWith("[")) return "invalid IPv6 address";
    const port = /:([^:]*)$/.exec(hostPort);
    if (port !== null && !/^[0-9]*$/.test(port[1] ?? "")) return "invalid port number";
    if (port !== null && Number(port[1]) > 65535) return "invalid port number";
  }
  return "invalid domain character";
}

// ASCII letters lowercased, others kept.
function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

// `str::eq_ignore_ascii_case`.
function eqIgnoreAsciiCase(a: string, b: string): boolean {
  return asciiLower(a) === asciiLower(b);
}

// A plain JSON object as json.ts parses it.
function isObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// `Value::get(key)`: only objects have keys.
function getKey(value: unknown, key: string): unknown {
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}
