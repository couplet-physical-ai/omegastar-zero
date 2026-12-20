// Enrollment: one-time codes, the address and pin a Proxmox node uses to reach this server, and `enroll.sh`.

import "reflect-metadata";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { PemConverter, X509Certificate } from "@peculiar/x509";

import { parseIpAddr } from "../../core/index.ts";
import type { AppState, Config, IpAddr } from "../../core/index.ts";
import { running } from "../setup/index.ts";
import { CertInfo, type CertResolver } from "../setup/tls.ts";
import { random } from "./crypto.ts";
import { ProxmoxError } from "./error.ts";
import SCRIPT from "./enroll.sh" with { type: "text" };

/** Crockford's base32: no I, L, O or U to misread. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** How long a code works. */
export const CODE_MINUTES = 30;

/** A new code, `XXXXX-XXXXX`, about 50 bits. */
export function newCode(): string {
  const bytes = random(10);
  let chars = "";
  for (const b of bytes) {
    chars += ALPHABET[b % 32] ?? "";
  }
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
}

const WHITE_SPACE = /^\p{White_Space}$/u;

/** What is stored for a code: the SHA-256 of its characters, read the way people type them. */
export function codeHash(code: string): Buffer {
  let plain = "";
  for (const c of code) {
    if (WHITE_SPACE.test(c) || c === "-") {
      continue;
    }
    for (const upper of c.toUpperCase()) {
      plain += upper === "O" ? "0" : upper === "I" || upper === "L" ? "1" : upper;
    }
  }
  return createHash("sha256").update(plain, "utf8").digest();
}

/** Where a Proxmox node reaches this server, and the `curl --pinnedpubkey` pin when it has no trusted certificate. */
export interface Base {
  url: string;
  pin: string | null;
}

/** Rust's `str::trim`: Unicode White_Space at both ends. */
function trimWhiteSpace(text: string): string {
  return text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
}

const isAsciiDigits = (text: string): boolean => /^[0-9]*$/.test(text);

/** `str::rsplit_once(':')`. */
function rsplitColon(text: string): [string, string] | null {
  const at = text.lastIndexOf(":");
  return at < 0 ? null : [text.slice(0, at), text.slice(at + 1)];
}

/** Rust's `trim_start_matches('[')` then `trim_end_matches(']')`. */
function unbracket(text: string): string {
  return text.replace(/^\[+/, "").replace(/\]+$/, "");
}

/** Whether a canonical address is IPv6. */
export function isIpv6(ip: IpAddr): boolean {
  return ip.includes(":");
}

/** Rust's `IpAddr::is_loopback` of a canonical address. */
function isLoopbackIp(ip: IpAddr): boolean {
  return isIpv6(ip) ? ip === "::1" : ip.startsWith("127.");
}

/** A `Host` header as it may appear in a script: a name or address and a port. */
export function safeHost(host: string): boolean {
  return host !== "" && /^[A-Za-z0-9.\-:[\]]+$/.test(host);
}

export function loopback(host: string): boolean {
  const split = rsplitColon(host);
  const name =
    split !== null && !split[0].endsWith(":") && isAsciiDigits(split[1]) ? split[0] : host;
  const bare = unbracket(name);
  if (bare.toLowerCase() === "localhost") {
    return true;
  }
  const ip = parseIpAddr(bare);
  return ip !== null && isLoopbackIp(ip);
}

export function withPort(ip: IpAddr, port: number): string {
  return isIpv6(ip) ? `[${ip}]:${port}` : `${ip}:${port}`;
}

/** Whether `address` ends in a port: `10.0.0.5:7443` and `[fd00::5]:7443` do, `fd00::5` does not. */
export function hasPort(address: string): boolean {
  const split = rsplitColon(address);
  if (split === null) {
    return false;
  }
  const [name, port] = split;
  return port !== "" && isAsciiDigits(port) && (name.endsWith("]") || !name.includes(":"));
}

/** `address` as the nodes should call it, with `port` when it names none. */
export function reachable(text: string, port: number): string {
  const address = trimWhiteSpace(text);
  if (!safeHost(address) || loopback(address)) {
    throw new ProxmoxError({ kind: "Address", address });
  }
  if (hasPort(address)) {
    return address;
  }
  const ip = parseIpAddr(unbracket(address));
  return ip !== null ? withPort(ip, port) : `${address}:${port}`;
}

/**
 * Where the nodes reach this server.
 * That is `address` when the admin names one, then the domain, then the address the caller used.
 * A loopback caller gets the server's main address.
 * The connection is pinned unless the server answers with a certificate every node trusts.
 * Only a certificate from the public ACME authority is trusted that way.
 * `nodeAsked` is true for a Proxmox node fetching `enroll.sh`: the script then posts back to the address the node used.
 */
export function base(state: AppState, host: string | null, address: string | null, nodeAsked = false): Base {
  const config = state.config();
  const port = config.listen.port;
  if (address !== null) {
    return { url: `https://${reachable(address, port)}`, pin: pin(config) };
  }
  const setup = running();
  const domain = setup?.currentDomain() ?? config.domain ?? null;
  const asked = host !== null && safeHost(host) && !loopback(host) ? host : null;
  if (domain !== null) {
    // A node that fetched the script from another name or address reaches the server there, maybe not at the domain.
    if (nodeAsked && asked !== null && hostName(asked).toLowerCase() !== domain.toLowerCase()) {
      return { url: `https://${asked}`, pin: pinFor(setup?.tls().resolver(), config, hostName(asked)) };
    }
    return { url: `https://${domain}`, pin: pinFor(setup?.tls().resolver(), config, domain) };
  }
  const main: IpAddr = setup === undefined ? "127.0.0.1" : setup.address();
  return { url: `https://${asked ?? withPort(main, port)}`, pin: pin(config) };
}

/** The name of a `Host` header without its port and brackets. */
function hostName(host: string): string {
  const split = rsplitColon(host);
  const name = split !== null && !split[0].endsWith(":") && isAsciiDigits(split[1]) ? split[0] : host;
  return unbracket(name);
}

/**
 * The pin for a node calling this server at `name`.
 * It is null only for a certificate the public ACME authority issued.
 * A private ACME authority (`[acme] ca_root`), an uploaded certificate or the pinned self-signed one get a pin.
 * Version 0.2.5 never pinned a domain, so enrolling failed on a domain with a private certificate.
 */
export function pinFor(resolver: CertResolver | undefined, config: Config, name: string): string | null {
  if (resolver === undefined) {
    return null;
  }
  // Addresses are not sent as TLS server names, so a node calling one gets the pinned certificate.
  const served = parseIpAddr(name) === null ? resolver.resolve(name, []) : resolver.ownKey();
  if (served === undefined || served.cert === resolver.ownKey().cert) {
    return pin(config);
  }
  const uploaded = resolver.custom();
  const acmeIssued = uploaded === undefined || !CertInfo.covers(uploaded, name);
  if (acmeIssued && config.acme.caRoot === undefined) {
    return null;
  }
  return leafPin(served.cert);
}

/** The pin of the first certificate of a PEM chain. */
function leafPin(chain: string): string {
  try {
    return spkiPin(firstCertificate(chain));
  } catch (source) {
    throw new ProxmoxError({ kind: "CertificateParse", path: "the served certificate", source: source as Error });
  }
}

/** Rust's `PathBuf::join` of plain relative parts. */
function joinPath(dir: string, ...parts: string[]): string {
  return parts.reduce((path, part) => (path === "" || path.endsWith("/") ? `${path}${part}` : `${path}/${part}`), dir);
}

function pinnedCert(config: Config): string {
  return config.tlsCert ?? joinPath(config.dataDir, "tls", "cert.pem");
}

/**
 * The first `CERTIFICATE` block of a PEM file, as `CertificateDer::from_pem_file` reads it.
 * Version 0.2.5 also normalized whitespace, CR-only line endings, blank lines, and unpadded base64.
 */
function firstCertificate(pem: string): ArrayBuffer {
  const raw = pem.replace(/\r\n?/g, "\n").split("\n");
  if (raw.some((l) => l.trimStart() !== l && l.trimStart().startsWith("-----"))) throw new Error("an indented BEGIN or END line");
  const lines = raw.map((l) => l.trim());
  checkBlocks(lines);
  const padded = lines
    .filter(Boolean)
    .join("\n")
    .replace(/^([A-Za-z0-9+/]+)(\n-----END )/gm, (_m, l: string, e: string) => l + "=".repeat((4 - (l.length % 4)) % 4) + e);
  const found = PemConverter.decodeWithHeaders(padded).find((block) => block.type === "CERTIFICATE");
  if (found === undefined) {
    throw new Error("no items found");
  }
  return found.rawData;
}

/**
 * KEEP(H3: security; the pinned certificate decides which server clients trust; evidence
 * /data/omz/v03/scratch-px-pem-new/table.md cases 7, 22, 29, 30): refuses the PEM files v0.2.5 refused before any block
 * is read. The library reader skips them and could pin a different certificate.
 * Each BEGIN line must be well formed. Each block must end with its own END line before the next block starts.
 * Each block v0.2.5 decoded must be base64.
 */
const DECODED = new Set([
  "CERTIFICATE",
  "X509 CRL",
  "PRIVATE KEY",
  "RSA PRIVATE KEY",
  "EC PRIVATE KEY",
  "CERTIFICATE REQUEST",
  "PUBLIC KEY",
  "ECH CONFIGS",
]);

function checkBlocks(lines: string[]): void {
  let open: string | null = null;
  for (const line of lines) {
    if (line.startsWith("-----BEGIN")) {
      const label = /^-----BEGIN ([^-]*)-----$/.exec(line)?.[1];
      if (label === undefined) throw new Error(`malformed BEGIN line: ${line}`);
      if (open !== null) throw new Error(`no END line for ${open}`);
      open = label;
    } else if (line.startsWith("-----END")) {
      if (open === null || !line.startsWith(`-----END ${open}-----`)) throw new Error(`unexpected END line: ${line}`);
      open = null;
    } else if (open !== null && DECODED.has(open) && !/^[A-Za-z0-9+/]*=*$/.test(line)) {
      throw new Error(`the ${open} block is not base64`);
    }
  }
  if (open !== null) throw new Error(`no END line for ${open}`);
}

/** `sha256//<base64>` of the public key of the certificate clients pin, as `curl --pinnedpubkey` takes it. */
export function pin(config: Config): string {
  const path = pinnedCert(config);
  let der: ArrayBuffer;
  try {
    der = firstCertificate(readFileSync(path, "latin1"));
  } catch (source) {
    throw new ProxmoxError({ kind: "CertificatePem", path, source: source as Error });
  }
  try {
    return spkiPin(der);
  } catch (source) {
    throw new ProxmoxError({ kind: "CertificateParse", path, source: source as Error });
  }
}

/** `sha256//<base64>` of the certificate's raw `subjectPublicKeyInfo`. */
export function spkiPin(der: ArrayBuffer | Uint8Array): string {
  const key = new X509Certificate(der).publicKey.rawData;
  return `sha256//${createHash("sha256").update(new Uint8Array(key)).digest("base64")}`;
}

/**
 * The one line an admin runs as root on a Proxmox node.
 * The script is fetched whole before bash runs it.
 * A fetch that fails (no answer, a wrong pin) ends the line with curl's error and exit code, and nothing runs.
 * Piped into `bash -s`, an empty script exited 0.
 */
export function command(target: Base, code: string): string {
  const fetch = target.pin !== null ? `curl -fsSLk --pinnedpubkey '${target.pin}'` : "curl -fsSL";
  return `s=$(${fetch} ${target.url}/api/v1/proxmox/enroll.sh) && bash -c "$s" enroll.sh ${code}`;
}

/** `enroll.sh` for nodes that reach this server at `base`. */
export function script(target: Base): string {
  return SCRIPT.replaceAll("@OMZ_URL@", () => target.url).replaceAll(
    "@OMZ_PIN@",
    () => target.pin ?? "",
  );
}
