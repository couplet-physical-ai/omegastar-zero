// `omzero login`, `omzero account …` and `omzero profile …`.

import { writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { isatty } from "node:tty";

import {
  type Certificate,
  connect,
  Overrides,
  PairingCode,
  PREFIX,
  type Profile,
  Profiles,
  probeCertificate,
  Secret,
} from "../lib/profile/index.ts";
import type { ApiRequest } from "../modules/mcp/index.ts";
import { type Auth, Client, request, resolve, usage } from "./client.ts";
import { ApiError, chain, context, find, withContextAsync } from "./errors.ts";
import { jsonText, sortKeys } from "../core/json.ts";
import * as local from "./local.ts";
import { type Output, render } from "./render.ts";

// How often `omzero login --passkey` asks whether the browser has finished (milliseconds).
const POLL_EVERY = 2000;

const BEST: Auth = "Best";

// `#[derive(Subcommand)] enum ProfileCommand`.
export type ProfileCommand =
  // List profiles; `*` marks the current one
  | { kind: "List" }
  // Make a profile the current one
  | { kind: "Use"; name: string }
  // Show a profile, the current one by default, with its secrets shortened
  | { kind: "Show"; name?: string }
  // Forget a profile
  | { kind: "Remove"; name: string };

// `omzero login`: with a password, or with a passkey or Google in the system browser.
export interface LoginArgs {
  // The server's URL, or a pairing code (`OMZ1-…`) that also pins its certificate
  target?: string;
  // The server's URL (the same as the first argument)
  url?: string;
  // Pinned SHA-256 of the server certificate
  fingerprint?: string;
  // Trust the certificate shown without asking
  yes: boolean;
  // Your email, to sign in with your password
  email?: string;
  // Your password; asked for when not given (`OMZ_PASSWORD`)
  password?: string;
  // The new password to choose when yours is temporary (`OMZ_NEW_PASSWORD`)
  newPassword?: string;
  // Sign in with a passkey in the system browser
  passkey: boolean;
  // Sign in with Google in the system browser
  google: boolean;
  // An API key made in the app, saved instead of signing in
  apiKey?: string;
  // Profile name; the server's host by default
  profile?: string;
}

// `#[derive(Subcommand)] enum AccountCommand`.
export type AccountCommand =
  // Show how you sign in: password, passkeys and linked accounts
  | { kind: "Show" }
  // Change your password, set one on a passkey-only account, or stop using one with --remove
  | { kind: "Password"; value: PasswordArgs }
  // List, add, rename and delete your passkeys
  | { kind: "Passkeys"; command: PasskeysCommand };

export interface PasswordArgs {
  // Stop using a password and sign in with passkeys only; needs a passkey
  remove: boolean;
  // Your current password (`OMZ_PASSWORD`)
  current?: string;
  // The new password (`OMZ_NEW_PASSWORD`)
  new?: string;
}

// `#[derive(Subcommand)] enum PasskeysCommand`.
export type PasskeysCommand =
  // List your passkeys
  | { kind: "List" }
  // Add a passkey: opens the system browser, where you sign in and create it
  | { kind: "Add" }
  // Rename a passkey
  | { kind: "Rename"; id: string; label: string }
  // Delete a passkey; refused when it is your only way to sign in
  | { kind: "Delete"; id: string };

// Whether to trust a certificate that no trusted authority signed without asking.
export type Trust = "Yes" | "Ask";

// A plain JSON object as json.ts parses it (not an array, not a number wrapper).
function isObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// `Value::get(key)` for a string key: only objects have one.
export function getKey(value: unknown, key: string): unknown {
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

// `Value::pointer` (RFC 6901, as serde_json reads it).
export function pointer(value: unknown, path: string): unknown {
  if (path === "") return value;
  if (!path.startsWith("/")) return undefined;
  let target: unknown = value;
  for (const raw of path.slice(1).split("/")) {
    const token = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (isObject(target)) {
      if (!Object.hasOwn(target, token)) return undefined;
      target = target[token];
    } else if (Array.isArray(target)) {
      if (!/^(0|[1-9][0-9]*)$/.test(token)) return undefined;
      const index = Number(token);
      if (index >= target.length) return undefined;
      target = target[index];
    } else {
      return undefined;
    }
  }
  return target;
}

// `eprintln!`.
function eprintln(line: string): void {
  process.stderr.write(`${line}\n`);
}

// `println!`.
function println(line: string): void {
  process.stdout.write(`${line}\n`);
}

// `io::stdin().is_terminal()`: isatty(0), without opening a stdin stream.
function stdinIsTerminal(): boolean {
  return isatty(0);
}

// `eprint!` before blocking on the terminal: written at once, so the prompt shows before the read.
function prompt(shown: string): void {
  writeSync(2, shown);
}

// Drops everything written to it: where readline echoes what is typed at a hidden prompt.
const SINK = new Writable({ write: (_chunk, _encoding, done) => done() });

// Reads one line after the prompt. Returns an empty string at end of input.
// Hidden input disables terminal echo and writes typed characters to `SINK`.
// Readline restores the terminal before Ctrl+C is passed on as SIGINT.
function readLine(label: string, hidden: boolean): Promise<string> {
  prompt(label);
  const rl = createInterface({
    input: process.stdin,
    ...(hidden ? { output: SINK, terminal: true } : { terminal: false }),
    historySize: 0,
  });
  return new Promise((done) => {
    let answer = "";
    rl.once("line", (line) => {
      answer = line;
      rl.close();
    });
    rl.once("SIGINT", () => {
      rl.close();
      process.kill(process.pid, "SIGINT");
    });
    rl.once("close", () => {
      if (hidden) prompt("\n");
      done(answer);
    });
  });
}

// The host of `url`, used to name profiles and keys.
export function hostOf(url: string): string {
  const parts = url.split("://");
  const rest = parts[parts.length - 1] ?? url;
  const authority = rest.split("/")[0] ?? rest;
  if (authority.startsWith("[")) {
    const v6 = authority.slice(1);
    return v6.split("]")[0] ?? v6;
  }
  return authority.split(":")[0] ?? authority;
}

function short(secret: Secret | undefined): string {
  if (secret === undefined) return "";
  const shown = [...secret.expose()].slice(0, 10).join("");
  return `${shown}…`;
}

// The URL and pin for `login`: from a pairing code, the given fingerprint, or the server's
// certificate after confirmation.
export async function server(
  target: string,
  fingerprint: string | undefined,
  trust: Trust,
): Promise<[string, string | undefined]> {
  if (target.trim().startsWith(PREFIX)) {
    let pairing: PairingCode;
    try {
      pairing = PairingCode.parse(target);
    } catch (error) {
      throw usage(error instanceof Error ? error.message : String(error));
    }
    const connected = await connect(pairing);
    return [connected.url, pairing.fingerprint];
  }
  const url = target.replace(/\/+$/, "");
  if (fingerprint !== undefined || !url.startsWith("https://")) {
    return [url, fingerprint];
  }
  const certificate: Certificate = await probeCertificate(url);
  if (certificate.kind === "Trusted") {
    return [url, undefined];
  }
  eprintln(
    `${url} presents a certificate no trusted authority signed.\n` +
      `SHA-256 fingerprint: ${colons(certificate.fingerprint)}\n` +
      "Compare it with the fingerprint `sudo omzero status` prints on the server.",
  );
  await confirm(trust);
  return [url, certificate.fingerprint];
}

// `ab12…` as `AB:12:…`, the way openssl prints fingerprints.
export function colons(hex: string): string {
  const bytes = new TextEncoder().encode(hex);
  const lossy = new TextDecoder("utf-8", { ignoreBOM: true });
  const pairs: string[] = [];
  for (let i = 0; i < bytes.length; i += 2) {
    pairs.push(lossy.decode(bytes.subarray(i, i + 2)).toUpperCase());
  }
  return pairs.join(":");
}

async function confirm(trust: Trust): Promise<void> {
  if (trust === "Yes") return;
  if (!stdinIsTerminal()) {
    throw usage("pass --yes to trust this certificate, or --fingerprint <sha256> to pin it");
  }
  const answer = (await readLine("Trust this certificate and pin it in the profile? [y/N] ", false)).trim();
  if (answer === "y" || answer === "Y" || answer === "yes") return;
  throw new Error("cancelled");
}

// Signs in, makes a personal API key named after this machine's view of the host, saves the profile.
export async function login(args: LoginArgs): Promise<void> {
  if (args.fingerprint !== "") return signIn(args);
  // `--fingerprint ""` pins nothing, as in v0.2.5; a certificate error then says why the pin did not apply.
  try {
    return await signIn(args);
  } catch (error) {
    if (!/certificate/i.test(chain(error))) throw error;
    throw context("--fingerprint is empty, so no certificate is pinned: pass the SHA-256 fingerprint, or --yes", error);
  }
}

async function signIn(args: LoginArgs): Promise<void> {
  const trust: Trust = args.yes ? "Yes" : "Ask";
  const target = args.target ?? args.url ?? "";
  const [url, fingerprint] = await server(target, args.fingerprint, trust);
  const base: Profile = { url: url.replace(/\/+$/, "") };
  if (fingerprint !== undefined && fingerprint !== "") base.fingerprint = fingerprint;
  if (args.apiKey !== undefined) {
    const key = args.apiKey === "-" ? await keyFromStdin() : args.apiKey;
    const name = await saveKey(base, key, args.profile);
    println(`Signed in to ${url} as profile ${name}.`);
    return;
  }
  const client = new Client({ ...base });
  let session: string;
  if (args.passkey || args.google) {
    const method = args.passkey ? "passkey" : "google";
    session = await browserSignIn(client, method, openBrowser, POLL_EVERY);
  } else {
    const email = args.email ?? "";
    const typed = args.password ?? (await ask("Password", "--password"));
    const newPassword = args.newPassword;
    session = await passwordSignIn(client, email, typed, () =>
      newPassword === undefined ? choose("--new-password") : newPassword,
    );
  }
  const name = await saveSession(base, session, args.profile);
  println(`Signed in to ${url} as profile ${name}.`);
}

function loginRequest(body: unknown): ApiRequest {
  return request("POST", "/api/auth/login", body);
}

// The session of `email`. A temporary password is replaced with the one `newPassword` gives.
export async function passwordSignIn(
  client: Client,
  email: string,
  secret: string,
  newPassword: () => string | Promise<string>,
): Promise<string> {
  const first = { email, password: secret };
  let answer: unknown;
  try {
    answer = await client.send(loginRequest(first), BEST);
  } catch (error) {
    if (code(error) === "password_change_required") {
      eprintln("Your password is temporary: choose a new one.");
      const body = { email, password: secret, new_password: await newPassword() };
      return text(await client.send(loginRequest(body), BEST), "/session");
    }
    throw error;
  }
  return text(answer, "/session");
}

// The error code of a failed API call.
export function code(error: unknown): string | undefined {
  return find(error, ApiError)?.code;
}

// Signs in with `method` in the system browser, which `open` starts, and waits for the session.
// `every` is the pause between polls in milliseconds.
export async function browserSignIn(
  client: Client,
  method: string,
  open: (url: string) => void,
  every: number,
): Promise<string> {
  const create = request("POST", "/api/auth/handoff", { method });
  const handoff = await client.send(create, BEST);
  const url = text(handoff, "/url");
  eprintln(`Finish signing in in your browser:\n  ${url}`);
  open(url);
  const claim = request("POST", `/api/auth/handoff/${text(handoff, "/id")}/claim`, {
    poll_token: text(handoff, "/poll_token"),
  });
  for (;;) {
    const answer = await client.send(claim, BEST);
    const session = pointer(answer, "/session");
    if (typeof session === "string") return session;
    await Bun.sleep(every);
  }
}

// Opens `url` in the system browser, if there is one: `open` on macOS, else `xdg-open`, started
// with null standard streams and never waited for (Rust's `Command::spawn` with the child dropped).
export function openBrowser(url: string): void {
  const program = process.platform === "darwin" ? "open" : "xdg-open";
  try {
    const child = Bun.spawn([program, url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    child.unref();
  } catch {
    eprintln("Open the link above in a browser.");
  }
}

// A secret typed at the terminal without echo; `flag` gives it without a terminal.
async function ask(label: string, flag: string): Promise<string> {
  if (!stdinIsTerminal()) {
    throw usage(`${label} needed: pass ${flag}`);
  }
  return readLine(`${label}: `, true);
}

// A new password typed twice.
async function choose(flag: string): Promise<string> {
  const first = await ask("New password", flag);
  if ((await ask("New password again", flag)) !== first) {
    throw new Error("the two passwords differ");
  }
  return first;
}

// Makes a personal API key with `session`, saves the profile and returns its name.
async function saveSession(
  base: Profile,
  session: string,
  name: string | undefined,
): Promise<string> {
  const host = hostOf(base.url);
  const signedIn: Profile = { ...base, session: new Secret(session) };
  const key = await withContextAsync("signed in, but the server refused to make the profile's API key", () =>
    new Client({ ...signedIn }).send(request("POST", "/api/keys", { name: `omzero ${host}` }), BEST),
  );
  const withKey: Profile = { ...signedIn, apiKey: new Secret(text(key, "/token")) };
  const chosen = name ?? host;
  const before = Profiles.load();
  const previous = before.currentProfile() === undefined ? undefined : before.currentName(new Overrides());
  save(chosen, withKey);
  if (previous !== undefined && previous !== chosen) {
    eprintln(`Commands now use profile ${chosen} (before: ${previous}). Switch back with \`omzero profile use ${previous}\`.`);
  }
  return chosen;
}

// `login --api-key`: checks `key` with `GET /api/me`, saves it in profile `name` (the host by default) and returns
// the name. The profile becomes the current one only when the file names none. A key made for an agent must not
// change the server a person's own commands and the desktop app, which share the file, use.
export async function saveKey(base: Profile, key: string, name: string | undefined): Promise<string> {
  const withKey: Profile = { ...base, apiKey: new Secret(key) };
  await new Client({ ...withKey }).send(request("GET", "/api/me"), BEST);
  const chosen = name ?? hostOf(base.url);
  const profiles = Profiles.load();
  const kept = profiles.currentProfile() === undefined ? undefined : profiles.currentName(new Overrides());
  profiles.upsert(chosen, withKey);
  if (kept !== undefined && kept !== chosen) {
    profiles.current = kept;
    eprintln(`The current profile stays ${kept}. Use this one with OMZ_PROFILE=${chosen}, or make it current with \`omzero profile use ${chosen}\`.`);
  }
  profiles.save();
  return chosen;
}

// Runs `omzero account …` against the profile in use.
export async function account(command: AccountCommand, output: Output): Promise<void> {
  let client: Client;
  if (command.kind === "Password" && !(await local.loadLocalWanted())) {
    client = new Client(sessionFirst((await resolve()).profile));
  } else {
    client = await Client.loadFromEnv();
  }
  const shown = await accountWith(client, command, output, openBrowser);
  if (shown !== "") {
    println(shown);
  }
}

// Only a session may give a passkey-only account its first password, so a profile with an app
// session sends that and not its API key.
export function sessionFirst(given: Profile): Profile {
  if (given.session !== undefined) {
    const copy: Profile = { ...given };
    delete copy.apiKey;
    return copy;
  }
  return given;
}

async function call(client: Client, method: string, uri: string, body?: unknown): Promise<unknown> {
  return client.send(request(method, uri, body), BEST);
}

export async function accountWith(
  client: Client,
  command: AccountCommand,
  output: Output,
  open: (url: string) => void,
): Promise<string> {
  switch (command.kind) {
    case "Show":
      return render(await call(client, "GET", "/api/me/security"), output);
    case "Password":
      return password(client, command.value);
    case "Passkeys":
      return passkeys(client, command.command, output, open);
  }
}

async function password(client: Client, args: PasswordArgs): Promise<string> {
  if (args.remove) {
    await call(client, "DELETE", "/api/me/password");
    return "Password removed: sign in with a passkey from now on.";
  }
  const security = await call(client, "GET", "/api/me/security");
  const hasPassword = getKey(security, "password") === true;
  let current: string | null = null;
  if (hasPassword) {
    current = args.current ?? (await ask("Current password", "--current"));
  }
  const newPassword = args.new ?? (await choose("--new"));
  const body = { current, new: newPassword };
  await call(client, "POST", "/api/me/password", body);
  return hasPassword ? "Password changed." : "Password set.";
}

async function passkeys(
  client: Client,
  command: PasskeysCommand,
  output: Output,
  open: (url: string) => void,
): Promise<string> {
  switch (command.kind) {
    case "List":
      return render(await call(client, "GET", "/api/me/passkeys?limit=200"), output);
    case "Add": {
      const answer = await call(client, "POST", "/api/me/passkeys/register", {});
      const url = text(answer, "/url");
      open(url);
      return `Add the passkey in your browser:\n  ${url}\nThen \`omzero account passkeys list\` shows it.`;
    }
    case "Rename": {
      const uri = `/api/me/passkeys/${command.id}`;
      const body = { label: command.label };
      return render(await call(client, "PATCH", uri, body), output);
    }
    case "Delete":
      await call(client, "DELETE", `/api/me/passkeys/${command.id}`);
      return "Passkey deleted.";
  }
}

function text(value: unknown, path: string): string {
  const found = pointer(value, path);
  if (typeof found === "string") return found;
  throw new Error(`the server's answer has no ${path}: ${jsonText(sortKeys(value))}`);
}

// Adds or replaces profile `name`, makes it current and writes the file.
export function save(name: string, saved: Profile): void {
  const profiles = Profiles.load();
  profiles.upsert(name, saved);
  profiles.save();
}

// Rust `{name:20}`: pads to 20 characters (Unicode scalar values) with spaces.
function pad(name: string, width: number): string {
  const count = [...name].length;
  return count >= width ? name : name + " ".repeat(width - count);
}

// Byte order of UTF-8 strings, the order of a Rust `BTreeMap<String, _>`.
function byBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function profile(command: ProfileCommand): void {
  const profiles = Profiles.load();
  switch (command.kind) {
    case "List": {
      const current = profiles.currentName(Overrides.fromEnv());
      const names = [...profiles.profiles.keys()].toSorted(byBytes);
      for (const name of names) {
        const p = profiles.profiles.get(name);
        if (p === undefined) continue;
        const mark = name === current ? "*" : " ";
        println(`${mark} ${pad(name, 20)} ${p.url}`);
      }
      break;
    }
    case "Use": {
      if (!profiles.profiles.has(command.name)) {
        throw usage(`no profile named ${command.name}`);
      }
      profiles.current = command.name;
      profiles.save();
      break;
    }
    case "Show": {
      const name = command.name ?? profiles.currentName(Overrides.fromEnv());
      const p = profiles.profiles.get(name);
      if (p === undefined) {
        throw usage(`no profile named ${name}`);
      }
      println(`name         ${name}`);
      println(`url          ${p.url}`);
      println(`fingerprint  ${p.fingerprint ?? ""}`);
      println(`api_key      ${short(p.apiKey)}`);
      println(`session      ${short(p.session)}`);
      println(`setup_token  ${short(p.setupToken)}`);
      break;
    }
    case "Remove": {
      if (!profiles.profiles.delete(command.name)) {
        throw usage(`no profile named ${command.name}`);
      }
      if (profiles.current === command.name) {
        profiles.current = undefined;
      }
      profiles.save();
      break;
    }
  }
}

/**
 * `omzero logout [name]`: deletes the profile's own API key, then forgets the profile.
 * The key is the one the server marks `current` for this very request, never one found by name.
 * Without an answer from the server the profile is forgotten anyway, and the key may remain.
 */
export async function logout(name: string | undefined): Promise<void> {
  const profiles = Profiles.load();
  const chosen = name ?? profiles.currentName(Overrides.fromEnv());
  const saved = profiles.profiles.get(chosen);
  if (saved === undefined) {
    throw usage(`no profile named ${chosen}`);
  }
  if (saved.apiKey !== undefined) {
    eprintln(await revokeOwnKey({ url: saved.url, fingerprint: saved.fingerprint, apiKey: saved.apiKey }));
  }
  profiles.profiles.delete(chosen);
  if (profiles.current === chosen) {
    profiles.current = undefined;
  }
  profiles.save();
  println(`Forgot profile ${chosen}.`);
}

const MAY_REMAIN = "It may remain: delete it in Settings → My API keys.";

/** Deletes the key `keyed` signs in with and says what happened. */
async function revokeOwnKey(keyed: Profile): Promise<string> {
  const client = new Client({ ...keyed });
  let listed: unknown;
  try {
    listed = await client.send(request("GET", "/api/keys"), BEST);
  } catch (error) {
    const refused = find(error, ApiError);
    if (refused?.status === 401) return "The profile's API key no longer works, so there is nothing to delete.";
    return `Could not reach the server to delete the profile's API key (${chain(error)}). ${MAY_REMAIN}`;
  }
  const items = Array.isArray(listed) ? listed : ((listed as { items?: unknown[] } | null)?.items ?? []);
  const own = items.find((item): item is { id: string; name?: string } => (item as { current?: unknown }).current === true);
  if (own === undefined) {
    return `The server did not say which key this profile signs in with (a server older than v0.3.0). ${MAY_REMAIN}`;
  }
  try {
    await client.send(request("DELETE", `/api/keys/${encodeURIComponent(own.id)}`), BEST);
  } catch (error) {
    return `Could not delete the profile's API key "${own.name ?? own.id}" (${chain(error)}). ${MAY_REMAIN}`;
  }
  return `Deleted the profile's API key "${own.name ?? own.id}" on the server.`;
}

/** `--api-key -`: the key on the first line of standard input, typed or piped. */
async function keyFromStdin(): Promise<string> {
  const line = stdinIsTerminal() ? await readLine("API key: ", true) : (await Bun.stdin.text()).split("\n")[0];
  const key = (line ?? "").trim();
  if (key === "") throw usage("--api-key -: standard input held no key");
  return key;
}
