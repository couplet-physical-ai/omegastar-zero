// `omzero server`: the domain, certificates, Google sign-in and service hosts of a set-up server.
// Works with an admin profile from anywhere, and as root on the server itself (local root access).

import { readFileSync } from "node:fs";

import type { ApiRequest } from "../modules/mcp/index.ts";
import { Client, request, usage } from "./client.ts";
import * as dynamic from "./dynamic.ts";
import { bail, withContext, withContextAsync } from "./errors.ts";
import { jsonText, sortKeys } from "../core/json.ts";
import { type Output, render } from "./render.ts";
import * as updateCmd from "./update_cmd.ts";
import type { UpdateCommand } from "./update_cmd.ts";

const DOMAIN = "/api/v1/server/domain";
const CERTIFICATE = "/api/v1/server/certificate";
const GOOGLE = "/api/v1/server/sso/google";
const HOSTNAMES = "/api/v1/server/hostnames";
/** Milliseconds between polls. */
const POLL = 2000;

export type ServerCommand =
  /** The server's domain and its certificate: show, check, set or remove */
  | { kind: "Domain"; command: DomainCommand }
  /** Use your own certificate instead of Let's Encrypt, or stop using it */
  | { kind: "Certificate"; command: CertificateCommand }
  /** Google sign-in: turn on with an OAuth client, or turn off */
  | { kind: "Google"; command: GoogleCommand }
  /** Services with a host of their own (<prefix>.<domain>, or a dedicated port) */
  | { kind: "Hostnames"; command: HostnamesCommand }
  /** Updates of the server: status, check, apply (download, switch, restart, roll back) and settings */
  | { kind: "Update"; command: UpdateCommand }
  /** Turn the Google-only sign-in lock off, as root on the server, when nobody can sign in */
  | { kind: "GoogleLockOff"; config: string }
  /** Any other `server.*` API operation, such as `runtime show`, made from the server's API description */
  | { kind: "Api"; value: string[] };

export type DomainCommand =
  /** Show the domain, certificate status, Google sign-in and service hosts */
  | { kind: "Show" }
  /** Check that a domain points to this server and port 443 is open, with what to fix */
  | { kind: "Check"; domain: string; noMeetings: boolean }
  /** Set or change the domain; certificates come from Let's Encrypt without a restart */
  | {
      kind: "Set";
      domain: string;
      skipChecks: boolean;
      noMeetings: boolean;
      meetings: boolean;
      noWait: boolean;
      /** Seconds; 180 by default. */
      timeout: number;
    }
  /** Remove the domain: back to the address and the pinned certificate */
  | { kind: "Remove"; noWait: boolean; timeout: number };

export type CertificateCommand =
  /** Use your own certificate for the DNS names it covers */
  | { kind: "Set"; cert: string; key: string }
  /** Stop using the uploaded certificate */
  | { kind: "Remove" }
  /** Replace the pinned self-signed certificate; every paired client must pin the new fingerprint */
  | { kind: "RotatePinned" };

export type GoogleCommand =
  /** Turn on Google sign-in; the redirect URI to allow is in `omzero server domain show` */
  | { kind: "Set"; clientId: string; clientSecret?: string }
  /** Turn off Google sign-in */
  | { kind: "Remove" };

export type HostnamesCommand =
  /** List the service hosts */
  | { kind: "List" }
  /** Give a service its own host, e.g. `set erp --prefix erp --upstream 10.0.0.5:8080` */
  | { kind: "Set"; service: string; prefix: string; upstream: string; port?: number }
  /** Stop serving a service at its own host and port */
  | { kind: "Remove"; service: string };

// JSON value helpers

function isObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** `Value::get(key)` on an object. */
function get(value: unknown, key: string): unknown {
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

/** `Value::pointer`: RFC 6901, as serde_json reads it. */
export function pointer(value: unknown, path: string): unknown {
  if (path === "") {
    return value;
  }
  if (!path.startsWith("/")) {
    return undefined;
  }
  let target: unknown = value;
  for (const raw of path.slice(1).split("/")) {
    const token = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (isObject(target)) {
      if (!Object.hasOwn(target, token)) {
        return undefined;
      }
      target = target[token];
    } else if (Array.isArray(target)) {
      if (!/^(0|[1-9][0-9]*)$/.test(token)) {
        return undefined;
      }
      const index = Number(token);
      if (index >= target.length) {
        return undefined;
      }
      target = target[index];
    } else {
      return undefined;
    }
  }
  return target;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** Rust `{:width}` on a string: pads with spaces to `width` chars. */
function pad(value: string, width: number): string {
  const chars = [...value].length;
  return chars >= width ? value : value + " ".repeat(width - chars);
}

/** `str::get(..n)` on bytes: the first `n` bytes, or "" when `n` is past the end or inside a char. */
function prefixBytes(value: string, n: number): string {
  const bytes = new TextEncoder().encode(value);
  if (bytes.length < n) {
    return "";
  }
  const next = bytes[n];
  if (next !== undefined && (next & 0xc0) === 0x80) {
    return "";
  }
  return new TextDecoder().decode(bytes.subarray(0, n));
}

// requests

function readText(path: string): string {
  const bytes = readFileSync(path);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export function readFile(path: string): string {
  return withContext(`reading ${path}`, () => readText(path));
}

export function domainRequest(command: DomainCommand): ApiRequest {
  switch (command.kind) {
    case "Show":
      return request("GET", DOMAIN, undefined);
    case "Check":
      return request("POST", `${DOMAIN}/check`, {
        domain: command.domain,
        meetings: !command.noMeetings,
      });
    case "Set": {
      // Null leaves Meetings to the server: on for a new domain, unchanged for the same one.
      const choice = command.noMeetings ? false : command.meetings ? true : null;
      const body = { domain: command.domain, skip_checks: command.skipChecks, meetings: choice };
      return request("PUT", DOMAIN, body);
    }
    case "Remove":
      return request("DELETE", DOMAIN, undefined);
  }
}

export function servicePath(service: string): string {
  const valid =
    service !== "" && [...service].every((c) => (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c === "-");
  if (valid) {
    return `${HOSTNAMES}/${service}`;
  }
  throw usage(`${JSON.stringify(service)} is not a service id`);
}

/** `omzero server <words>` as the generated command `server <words>`. */
export function apiWords(words: string[]): string[] {
  return ["server", ...words];
}

/** The request a command sends. */
export function toRequest(command: ServerCommand): ApiRequest {
  switch (command.kind) {
    case "Domain":
      return domainRequest(command.command);
    case "Certificate": {
      const sub = command.command;
      switch (sub.kind) {
        case "Set": {
          const certPem = readFile(sub.cert);
          const keyPem = readFile(sub.key);
          return request("PUT", CERTIFICATE, { cert_pem: certPem, key_pem: keyPem });
        }
        case "Remove":
          return request("DELETE", CERTIFICATE, undefined);
        case "RotatePinned":
          return request("POST", `${CERTIFICATE}/pinned/rotate`, undefined);
      }
      break;
    }
    case "Google": {
      const sub = command.command;
      switch (sub.kind) {
        case "Set": {
          const secret = sub.clientSecret === undefined ? "" : sub.clientSecret.trim();
          if (secret === "") {
            throw usage("give the client secret with --client-secret or on standard input");
          }
          return request("PUT", GOOGLE, { client_id: sub.clientId, client_secret: secret });
        }
        case "Remove":
          return request("DELETE", GOOGLE, undefined);
      }
      break;
    }
    case "Hostnames": {
      const sub = command.command;
      switch (sub.kind) {
        case "List":
          return request("GET", HOSTNAMES, undefined);
        case "Set":
          return request("PUT", servicePath(sub.service), {
            prefix: sub.prefix,
            upstream: sub.upstream,
            port: sub.port ?? null,
          });
        case "Remove":
          return request("DELETE", servicePath(sub.service), undefined);
      }
      break;
    }
    case "Update":
      return updateCmd.toRequest(command.command);
    case "Api":
      throw usage(`server ${command.value.join(" ")} runs as a generated command`);
    case "GoogleLockOff":
      throw usage("server google-lock-off runs on the server itself, with its config and database");
  }
  throw new Error("unreachable");
}

// text for people

/** `value.pointer(pointer)` as a string, or "". */
export function text(value: unknown, path: string): string {
  const found = pointer(value, path);
  return typeof found === "string" ? found : "";
}

/** `Let's Encrypt R11, until 2027-03-16, for work.example.com`. */
export function certificateLine(cert: unknown): string {
  const names = strings(get(cert, "names"));
  const until = prefixBytes(text(cert, "/not_after"), 10);
  return `${text(cert, "/issuer")} (${text(cert, "/source")}), until ${until}, for ${names.join(", ")}`;
}

export function hostnameLine(host: unknown): string {
  const cert = get(host, "certificate");
  const certificate = cert !== undefined && cert !== null ? `, certificate ${text(cert, "/status")}` : "";
  const port = get(host, "port");
  const portText = port === undefined ? "" : jsonText(sortKeys(port));
  return `  ${pad(text(host, "/service"), 12)} ${text(host, "/url")} -> ${text(host, "/upstream")} (port ${portText})${certificate}`;
}

/** The domain view as lines for people. */
export function domainSummary(view: unknown): string {
  const name = text(view, "/domain");
  const domain = name === "" ? "none: answering by address" : `${name} (${text(view, "/status")})`;
  const lines = [
    `domain       ${domain}`,
    `url          ${text(view, "/public_url")}`,
    `address      ${text(view, "/public_ip")}`,
    `pinned       ${text(view, "/fingerprint")}`,
  ];
  const cert = get(view, "certificate");
  if (cert !== undefined && cert !== null) {
    lines.push(`certificate  ${certificateLine(cert)}`);
  }
  const custom = get(view, "custom_certificate");
  if (custom !== undefined && custom !== null) {
    lines.push(`uploaded     ${certificateLine(custom)}`);
  }
  const error = text(view, "/error/message");
  if (error !== "") {
    lines.push(`error        ${error}`);
  }
  const google = pointer(view, "/google/enabled") === true ? "on" : "off";
  lines.push(`google       ${google}`);
  const redirect = text(view, "/google/redirect_uri");
  if (redirect !== "") {
    lines.push(`redirect URI ${redirect}`);
  }
  const apply = text(view, "/apply/status");
  if (apply !== "idle") {
    lines.push(`services     ${apply}: ${text(view, "/apply/detail")}`);
  }
  const services = get(view, "services");
  for (const service of Array.isArray(services) ? services : []) {
    const on = get(service, "enabled") === true;
    lines.push(`${pad(text(service, "/label").toLowerCase(), 12)} ${on ? "on" : "off"}`);
  }
  const hosts = get(view, "hostnames");
  if (Array.isArray(hosts) && hosts.length > 0) {
    lines.push("service hosts:");
    lines.push(...hosts.map(hostnameLine));
  }
  return lines.join("\n");
}

/** The preflight answer as lines for people. */
export function checkSummary(check: unknown): string {
  const ready = get(check, "ready") === true;
  const list = (key: string) => strings(get(check, key)).join(", ");
  const lines = [
    `${text(check, "/domain")} ${ready ? "is ready" : "is not ready"}`,
    `resolves to  ${list("resolves_to")}`,
    `this server  ${list("expected_ips")}`,
    `port 443     ${text(check, "/port_443")}`,
  ];
  const advice = get(check, "advice");
  for (const item of Array.isArray(advice) ? advice : []) {
    lines.push(`- ${typeof item === "string" ? item : ""}`);
  }
  return lines.join("\n");
}

/** What everyone who pinned the old certificate has to do after a rotation. */
export function rotatedNotice(fingerprint: string): string {
  return (
    `the pinned certificate is new: ${fingerprint}\n` +
    "desktop apps, phones and other CLI profiles that pinned the old one must pair or log in again"
  );
}

/** Whether a change is still under way: services moving, or the domain's certificate on its way. */
export function settled(view: unknown): boolean {
  return text(view, "/apply/status") !== "running" && text(view, "/status") !== "issuing";
}

/** Why the command fails although the server answered: a domain that is not ready, or a change that ended in an error. */
export function failure(command: ServerCommand, answer: unknown): string | undefined {
  if (command.kind !== "Domain") {
    return undefined;
  }
  const domain = text(answer, "/domain");
  switch (command.command.kind) {
    case "Check":
      return get(answer, "ready") === false ? `${domain} is not ready for the server` : undefined;
    case "Set":
    case "Remove":
      if (text(answer, "/status") === "error") {
        return `no certificate for ${domain}: ${text(answer, "/error/message")}`;
      }
      if (text(answer, "/apply/status") === "failed") {
        return `the services did not follow: ${text(answer, "/apply/detail")}`;
      }
      return undefined;
    case "Show":
      return undefined;
  }
}

/** Reads all of standard input as UTF-8, like `io::stdin().read_to_string`. */
async function readStdin(): Promise<string> {
  const bytes = await Bun.stdin.arrayBuffer();
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** Reads the secret from standard input when it was not given and input is piped in. */
export async function withStdinSecret(command: ServerCommand): Promise<ServerCommand> {
  if (
    command.kind === "Google" &&
    command.command.kind === "Set" &&
    command.command.clientSecret === undefined &&
    process.stdin.isTTY !== true
  ) {
    const secret = await withContextAsync("reading the client secret from standard input", readStdin);
    return {
      kind: "Google",
      command: { kind: "Set", clientId: command.command.clientId, clientSecret: secret },
    };
  }
  return command;
}

/** How long `command` waits for the change to settle, in seconds, if it does. */
export function waitFor(command: ServerCommand): number | undefined {
  if (command.kind === "Domain") {
    const sub = command.command;
    if ((sub.kind === "Set" || sub.kind === "Remove") && !sub.noWait) {
      return sub.timeout;
    }
  }
  return undefined;
}

/** Polls the domain until the change settles or `limit` seconds pass, telling people what changes. */
export async function wait(client: Client, start: unknown, limit: number): Promise<unknown> {
  let view = start;
  const deadline = performance.now() + limit * 1000;
  let said = "";
  while (!settled(view) && performance.now() < deadline) {
    const now = `certificate ${text(view, "/status")}, services ${text(view, "/apply/status")}`;
    if (now !== said) {
      process.stderr.write(`waiting: ${now}\n`);
      said = now;
    }
    await Bun.sleep(POLL);
    view = await client.send(request("GET", DOMAIN, undefined), "Best");
  }
  if (!settled(view)) {
    process.stderr.write("still under way; follow it with `omzero server domain show`\n");
  }
  return view;
}

export async function run(given: ServerCommand, output: Output): Promise<void> {
  if (given.kind === "Api") {
    return dynamic.run(apiWords(given.value), output);
  }
  if (given.kind === "Update") {
    return updateCmd.run(given.command, output);
  }
  if (given.kind === "GoogleLockOff") {
    const { googleLockOff } = await import("./google_lock_off.ts");
    process.stdout.write(`${await googleLockOff(given.config)}\n`);
    return;
  }
  const command = await withStdinSecret(given);
  const client = await Client.loadFromEnv();
  let answer: unknown = await client.send(toRequest(command), "Best");
  const limit = waitFor(command);
  if (limit !== undefined) {
    answer = await wait(client, answer, limit);
  }
  if (command.kind === "Certificate" && command.command.kind === "RotatePinned") {
    const pin = text(answer, "/fingerprint");
    const name = await client.repin(pin);
    if (name !== undefined && name !== null) {
      process.stderr.write(`profile ${name} now pins the new certificate\n`);
    }
    process.stderr.write(`${rotatedNotice(pin)}\n`);
  }
  const printed = humanText(command, answer, output);
  if (printed !== "") {
    process.stdout.write(`${printed}\n`);
  }
  const reason = failure(command, answer);
  if (reason !== undefined) {
    bail(reason);
  }
}

function humanText(command: ServerCommand, answer: unknown, output: Output): string {
  if (output === "Json") {
    return render(answer, output);
  }
  if (command.kind === "Domain" && command.command.kind === "Check") {
    return checkSummary(answer);
  }
  if (command.kind === "Hostnames") {
    const sub = command.command;
    switch (sub.kind) {
      case "Remove":
        return `${sub.service} has no host of its own now`;
      case "List": {
        const lines = Array.isArray(answer) ? answer.map(hostnameLine).join("\n") : "";
        return lines !== "" ? lines : "no service hosts";
      }
      case "Set":
        return hostnameLine(answer);
    }
  }
  return domainSummary(answer);
}
