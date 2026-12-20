// The HTTP client of the CLI: one server, its credentials, and how answers print.

import {
  Overrides,
  PIN_MISMATCH,
  PUBLIC_URL_HEADER,
  type PinnedClient,
  type Profile,
  Profiles,
  type Resolved,
  type Secret,
  domainSwitch,
  pinnedClient,
} from "../lib/profile/index.ts";
import { VERSION as CURRENT } from "./commands.ts";
import type { ApiRequest } from "../modules/mcp/index.ts";
import { ApiError, UsageError, chain, displayError, usage, withContextAsync } from "./errors.ts";
import { jsonText, sortKeys } from "../core/json.ts";
import { type Json, asStr, parseJsonBytes, pointer } from "./json.ts";
import * as local from "./local.ts";
import { type Output, render } from "./render.ts";

/**
 * The response header with the server's version (the update library's `VERSION_HEADER`; a test checks they agree).
 * Named here so a command does not load the update library, which brings the whole core with it.
 */
export const VERSION_HEADER = "x-omz-version";

export { ApiError, UsageError, usage };

/** Where an answer is written. */
export type Sink = "Terminal" | /** A file or a pipe. */ "Pipe";

/** Where `Answer.write` puts its bytes. */
export interface Writer {
  write(chunk: Uint8Array): void | Promise<void>;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lossy = new TextDecoder("utf-8", { ignoreBOM: true });
const encoder = new TextEncoder();

/** An API answer: JSON (`null` when empty) or text, else the bytes of a file such as a zip. */
export class Answer {
  private constructor(
    readonly kind: "Json" | "File",
    readonly value: Json,
    readonly contentType: string,
    readonly bytes: Uint8Array,
  ) {}

  static json(value: Json): Answer {
    return new Answer("Json", value, "", new Uint8Array());
  }

  static file(contentType: string, bytes: Uint8Array): Answer {
    return new Answer("File", null, contentType, bytes);
  }

  /**
   * Reads a body: JSON when it parses, text when the content type says text or none is given and it is UTF-8,
   * else a file kept byte for byte.
   */
  static read(contentType: string, bytes: Uint8Array): Answer {
    if (bytes.length === 0) {
      return Answer.json(null);
    }
    try {
      return Answer.json(parseJsonBytes(bytes) as Json);
    } catch {
      // not JSON
    }
    const kind = asciiLowercase(contentType);
    const textual =
      kind === "" || kind.startsWith("text/") || ["json", "xml", "yaml", "markdown"].some((word) => kind.includes(word));
    let text: string | undefined;
    try {
      text = utf8.decode(bytes);
    } catch {
      text = undefined;
    }
    if (text !== undefined && textual) {
      return Answer.json(text);
    }
    return Answer.file(contentType, bytes);
  }

  /** The answer as JSON, for callers that read fields; a file becomes its lossy text. */
  intoValue(): Json {
    return this.kind === "Json" ? this.value : lossy.decode(this.bytes);
  }

  /**
   * Writes the answer to `out`: JSON and text rendered for `output`, a file as its exact bytes.
   * A file is refused when `out` is a terminal.
   */
  async write(output: Output, out: Writer, sink: Sink): Promise<void> {
    if (this.kind === "Json") {
      const text = render(this.value, output);
      if (text !== "") {
        await out.write(encoder.encode(`${text}\n`));
      }
      return;
    }
    if (sink === "Terminal") {
      throw usage(
        `the answer is a file (${this.contentType}, ${this.bytes.length} bytes): send it to a file, as in \`> export.zip\``,
      );
    }
    await out.write(this.bytes);
  }

  /** [`Answer.write`] to standard output. */
  print(output: Output): Promise<void> {
    const sink: Sink = process.stdout.isTTY === true ? "Terminal" : "Pipe";
    return this.write(output, stdoutWriter, sink);
  }
}

/** Standard output, resolving once the chunk is handed to the system. */
export const stdoutWriter: Writer = {
  write(chunk) {
    return new Promise<void>((done, fail) => {
      process.stdout.write(chunk, (error) => (error ? fail(error) : done()));
    });
  },
};

function asciiLowercase(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function asciiUppercase(text: string): string {
  return text.replace(/[a-z]/g, (c) => c.toUpperCase());
}

/** Set once this process tried moving its profile to the server's domain. */
let followed = false;

/** Which credential a request carries: `Best` = the API key, else the session, else the setup token;
 * `Setup` = the setup token, else the best other one. */
export type Auth = "Best" | "Setup";

/** `http::Method::from_bytes`: a non-empty HTTP token. */
const METHOD = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** A server and the credentials to call it. */
export class Client {
  readonly base: string;
  private readonly http: PinnedClient;
  private readonly profile: Profile;
  /** The local admin `Authorization` value (scheme and token), which replaces every other credential. */
  private readonly localToken: Secret | undefined;
  /** The saved profile this client came from, which follows the server to its domain. */
  readonly savedAs: string | undefined;

  constructor(profile: Profile, localToken?: Secret, savedAs?: string) {
    this.http = pinnedClient(profile.fingerprint);
    this.base = profile.url.replace(/\/+$/, "");
    this.profile = profile;
    this.localToken = localToken;
    this.savedAs = savedAs;
  }

  /** `Client::new`. */
  static new(profile: Profile): Client {
    return new Client(profile);
  }

  /** A client that sends the local admin `header` (scheme and token) to the server `profile` points at. */
  static local(profile: Profile, header: Secret): Client {
    return new Client(profile, header);
  }

  /** Local root access when wanted (see `local.wanted`), else the profile in use after `OMZ_*` overrides. */
  static async loadFromEnv(): Promise<Client> {
    if (await local.loadLocalWanted()) {
      return local.loadLocalClient();
    }
    const overrides = Overrides.fromEnv();
    const resolved = Profiles.load().resolve(overrides);
    return Client.resolved(resolved, overrides);
  }

  /** The client for `resolved`. Only a saved profile used as saved follows the server to its domain. */
  static resolved(resolved: Resolved, overrides: Overrides): Client {
    const fromFile = overrides.url === undefined && overrides.fingerprint === undefined;
    return new Client(resolved.profile, undefined, fromFile ? resolved.name : undefined);
  }

  /** The pinned certificate fingerprint, if any. */
  pinned(): string | undefined {
    return this.profile.fingerprint;
  }

  /** The `Authorization` header of local root access, if this client uses it. */
  localHeader(): string | undefined {
    return this.localToken?.expose();
  }

  /** Sends `request` and returns the JSON answer; `null` for an empty one. */
  async send(call: ApiRequest, auth: Auth): Promise<Json> {
    return (await this.sendAnswer(call, auth)).intoValue();
  }

  /** Sends `request` and returns the answer, a file kept as bytes. */
  async sendAnswer(call: ApiRequest, auth: Auth): Promise<Answer> {
    if (!METHOD.test(call.method)) {
      throw usage(`invalid HTTP method: ${call.method}`);
    }
    const url = `${this.base}${call.uri}`;
    const headers = new Headers({ accept: "application/json" });
    const value = this.localHeader() ?? authorization(this.profile, auth);
    if (value !== undefined) {
      headers.set("authorization", value);
    }
    let body: Uint8Array | FormData | undefined;
    const payload = call.body;
    if (payload?.kind === "Json") {
      headers.set("content-type", "application/json");
      body = encoder.encode(jsonText(sortKeys(payload.value)));
    } else if (payload?.kind === "Form") {
      // The client adds the form's `multipart/form-data; boundary=…` Content-Type and length.
      body = (await import("../modules/mcp/index.ts")).formData(payload.parts);
    }
    const init: RequestInit = { method: call.method, headers };
    if (body !== undefined) {
      init.body = body;
    }
    const response: Response = await withContextAsync(`cannot reach ${url}`, () => this.http.fetch(url, init)).catch(
      (error: unknown) => {
        throw this.pinAdvice(error);
      },
    );
    const version = headerText(response.headers, VERSION_HEADER);
    if (version !== undefined) {
      await hintIfOlder(version);
    }
    const publicUrl = headerText(response.headers, PUBLIC_URL_HEADER);
    const contentType = headerText(response.headers, "content-type") ?? "";
    const bytes = new Uint8Array(await withContextAsync("reading the answer", () => response.arrayBuffer()));
    const answer = Answer.read(contentType, bytes);
    if (response.status >= 200 && response.status < 300) {
      if (publicUrl !== undefined) {
        await this.followDomain(publicUrl);
      }
      return answer;
    }
    throw upstreamHint(call.uri, apiError(response.status, answer.intoValue()));
  }

  /**
   * `error` with advice when the server's certificate is not the one this profile pinned.
   * A reinstalled server or a new certificate makes every profile that pinned the old one fail this way.
   * Any other error comes back as it is.
   */
  private pinAdvice(error: unknown): unknown {
    if (!pinMismatch(error)) {
      return error;
    }
    // oxlint-disable-next-line preserve-caught-error -- the text already holds the whole chain; a cause would print it twice
    return new Error(`${chain(error)}\n${pinMismatchHint(this.profile.url, this.savedAs)}`);
  }

  /**
   * Moves the saved profile from the server's address to its domain, once per process,
   * when the server names the domain and its certificate verifies (`contract/profile.md`).
   */
  async followDomain(publicUrl: string): Promise<void> {
    const name = this.savedAs;
    if (name === undefined) {
      return;
    }
    if (this.localToken !== undefined || followed) {
      return;
    }
    followed = true;
    const moved = await domainSwitch(this.profile, publicUrl);
    if (moved === undefined) {
      return;
    }
    try {
      const profiles = Profiles.load();
      if (follow(profiles, name, this.profile.url, moved.url)) {
        profiles.save();
      }
      process.stderr.write(`profile ${name} now uses ${moved.url}: the server's domain has a trusted certificate\n`);
    } catch (error) {
      process.stderr.write(`warning: cannot update profile ${name}: ${displayError(error)}\n`);
    }
  }

  /**
   * Pins `fingerprint` in the saved profile this client came from,
   * when that profile pinned the certificate the server just replaced.
   * Returns the profile's name when it changed.
   */
  repin(fingerprint: string): string | undefined {
    const name = this.savedAs;
    const old = this.profile.fingerprint;
    if (name === undefined || old === undefined) {
      return undefined;
    }
    const profiles = Profiles.load();
    if (!repin(profiles, name, old, fingerprint)) {
      return undefined;
    }
    profiles.save();
    return name;
  }
}

/** Whether a cause of `error` is a server certificate that is not the pinned one. */
function pinMismatch(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let current = error; typeof current === "object" && current !== null && !seen.has(current); ) {
    seen.add(current);
    if ((current as { code?: unknown }).code === PIN_MISMATCH) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * The `hint:` lines for a server whose certificate is not the one profile `name` pinned.
 * They name the real commands that pin the new certificate, with the profile's URL and name.
 */
function pinMismatchHint(url: string, name: string | undefined): string {
  const as = name === undefined ? "" : ` --profile ${name}`;
  return (
    "hint: the server's certificate is not the one this profile pinned; the server was reinstalled or its certificate changed\n" +
    `hint: while the server is in setup, pair again with \`omzero setup pair <code>${as}\`; \`omzero pair\` on the server prints the code\n` +
    `hint: otherwise log in again with \`omzero login ${url} --fingerprint <sha256> --email <you>${as}\`; ` +
    "`omzero status` on the server prints the fingerprint"
  );
}

/** A header as text, when it is visible ASCII (`HeaderValue::to_str`). */
function headerText(headers: Headers, name: string): string | undefined {
  const value = headers.get(name);
  return value !== null && /^[\t\x20-\x7e]*$/.test(value) ? value : undefined;
}

/** Whether this process already said the server is newer. */
let hinted = false;

/** Says once per run, on standard error, when the server is newer than this command. */
async function hintIfOlder(server: string): Promise<void> {
  if (hinted) {
    return;
  }
  hinted = true;
  // The same version needs no comparison, and so no update library.
  if (server === CURRENT) {
    return;
  }
  const { olderHint } = await import("./update_cmd.ts");
  const hint = olderHint(process.execPath ?? "", CURRENT, server);
  if (hint !== undefined) {
    process.stderr.write(`${hint}\n`);
  }
}

/** Plain lowercase hex, as a fingerprint is written with or without openssl's colons. */
export function plainHex(fingerprint: string): string {
  return fingerprint.replaceAll(":", "").trim().toLowerCase();
}

/** Changes the pin of profile `name` to `next` when it still pins `old`. */
export function repin(profiles: Profiles, name: string, old: string, next: string): boolean {
  const profile = profiles.profiles.get(name);
  if (profile?.fingerprint !== undefined && plainHex(profile.fingerprint) === plainHex(old)) {
    profile.fingerprint = next;
    return true;
  }
  return false;
}

/** Points profile `name` at `to` without a pinned certificate when it still points at `from`. */
export function follow(profiles: Profiles, name: string, from: string, to: string): boolean {
  const profile = profiles.profiles.get(name);
  if (profile !== undefined && profile.url === from) {
    profile.url = to;
    profile.fingerprint = undefined;
    return true;
  }
  return false;
}

/** The `Authorization` header value for `profile`. */
export function authorization(profile: Profile, auth: Auth): string | undefined {
  const setup = profile.setupToken === undefined ? undefined : `Setup ${profile.setupToken.expose()}`;
  const token = profile.apiKey ?? profile.session;
  const bearer = token === undefined ? undefined : `Bearer ${token.expose()}`;
  return auth === "Best" ? (bearer ?? setup) : (setup ?? bearer);
}

/** The error of a failed call: the `error` object of the body, else the body itself. */
export function apiError(status: number, value: Json): ApiError {
  const field = (key: string): string | undefined => asStr(pointer(value, `/error/${key}`));
  return new ApiError(
    status,
    field("code") ?? "http_error",
    field("message") ?? (typeof value === "string" ? value : jsonText(sortKeys(value))),
    field("hint") ?? "",
  );
}

/**
 * A connection's proxy passes the upstream service's own answer through.
 * A 401 or 403 in the upstream's own shape is then about the connection's stored secret, not the caller.
 * The error says so.
 */
export function upstreamHint(uri: string, error: ApiError): ApiError {
  const slug = /^\/api\/v1\/connections\/([^/?]+)\/proxy(?:[/?]|$)/.exec(uri)?.[1];
  if (slug === undefined || error.code !== "http_error" || (error.status !== 401 && error.status !== 403)) return error;
  const name = decodeURIComponent(slug);
  return new ApiError(
    error.status,
    error.code,
    error.message,
    `${name} answered ${error.status}, not this server: the connection's stored secret may be stale. An admin replaces it with \`omzero connections secret set ${name}\`.`,
  );
}

/** The profile in use, from the profile file and the `OMZ_*` overrides. */
export function resolve(): Resolved {
  return Profiles.load().resolve(Overrides.fromEnv());
}

/** An API request; `body` undefined sends none (a `null` body sends `null`). */
export function request(method: string, uri: string, body?: unknown): ApiRequest {
  // Bodies are plain JSON-shaped values built by the commands (Rust `json!`).
  return { method: asciiUppercase(method), uri, body: body === undefined ? null : { kind: "Json", value: body as Json } };
}
