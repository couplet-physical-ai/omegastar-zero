//! The addresses this server is reached at: its public IP, then its own interface addresses.

import { readFileSync, writeFileSync } from "node:fs";
import { isIPv6 } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import {
  dbg,
  debugStr,
  deserializeJsonText,
  HttpClient,
  installCryptoProvider,
  ipAddr,
  type IpAddr,
  logger,
  parseIpAddr,
  serde,
  SerdeError,
  string,
} from "../../core/index.ts";


const log = logger("omz_setup::host");

/// Overrides the public IP lookup. `none` or an empty value skips it.
export const PUBLIC_IP_ENV = "OMZ_PUBLIC_IP";
const LOOKUP_URL = "https://api.ipify.org";
const LOOKUP_TIMEOUT_MS = 5_000;
const INTERFACES_TIMEOUT_MS = 5_000;
/// Interfaces of container and VM bridges and of the K3s pod network, which no client reaches the server through.
const VIRTUAL_PREFIXES = ["cni", "flannel", "veth", "docker", "br-", "virbr", "lo"] as const;

/// The file in the data directory that keeps the last public IP a lookup found.
export const REMEMBERED_FILE = "public-ip";
/// How long a start waits for the lookup when it knows the last public IP.
/// A slower answer still updates the file for the next start.
const KNOWN_WAIT_MS = 1_500;

/// The last public IP a lookup found, kept across starts.
export interface Remembered {
  read(): IpAddr | undefined;
  write(ip: IpAddr): void;
}

/// The last public IP, kept in `dataDir/public-ip` (0600). A missing or unreadable file knows nothing.
export function rememberedIn(dataDir: string): Remembered {
  const path = join(dataDir, REMEMBERED_FILE);
  return {
    read: () => {
      try {
        return parseIpAddr(readFileSync(path, "utf8").trim()) ?? undefined;
      } catch {
        return undefined;
      }
    },
    write: (ip) => {
      try {
        writeFileSync(path, `${ip}\n`, { mode: 0o600 });
      } catch (error) {
        log.warn("cannot keep the public IP for the next start", { path, error: errorText(error) });
      }
    },
  };
}

/// How the public IP is found.
export type PublicIp = { kind: "Given"; ip: IpAddr } | { kind: "Lookup" } | { kind: "Skip" };

export const PublicIp = {
  Given(ip: IpAddr): PublicIp {
    return { kind: "Given", ip };
  },
  Lookup: { kind: "Lookup" } as PublicIp,
  Skip: { kind: "Skip" } as PublicIp,

  /// Reads the value of [`PUBLIC_IP_ENV`]; an unset variable means a lookup.
  fromEnv(value: string | undefined): PublicIp {
    if (value === undefined) return { kind: "Lookup" };
    const text = value.trim();
    if (text === "" || text === "none") return { kind: "Skip" };
    const ip = parseIpAddr(text);
    if (ip === null) {
      log.warn(`ignoring an invalid ${PUBLIC_IP_ENV}`, { value: dbg(text) });
      return { kind: "Lookup" };
    }
    return { kind: "Given", ip };
  },
};

/// What [`detect`] may use besides the network: the remembered public IP, and the lookup itself for the tests.
export interface DetectWith {
  remembered?: Remembered;
  look?: () => Promise<IpAddr | undefined>;
}

/// Public IP first, then the interface addresses, without duplicates. Never empty: falls back to loopback.
export async function detect(publicIp: PublicIp, using: DetectWith = {}): Promise<IpAddr[]> {
  let found: IpAddr | undefined;
  switch (publicIp.kind) {
    case "Given":
      found = publicIp.ip;
      break;
    case "Lookup":
      found = await lookupKnowing(using.remembered, using.look ?? lookup);
      break;
    case "Skip":
      found = undefined;
      break;
  }
  let interfaces: IpAddr[];
  try {
    interfaces = parseInterfaces(await interfaceAddresses());
  } catch (error) {
    log.warn("cannot list the network interfaces", { error });
    interfaces = [];
  }
  return merge(found, interfaces);
}

export function merge(publicIp: IpAddr | undefined, interfaces: readonly IpAddr[]): IpAddr[] {
  const all: IpAddr[] = publicIp === undefined ? [] : [publicIp];
  for (const ip of interfaces) {
    if (!all.includes(ip)) all.push(ip);
  }
  if (all.length === 0) all.push("127.0.0.1");
  return all;
}

/// The lookup, with what the last one found.
/// With no remembered IP the start waits for the lookup, as before.
/// With one, it waits at most [`KNOWN_WAIT_MS`] and uses the remembered IP when the lookup fails or is slow.
/// A failed lookup then leaves the server's address as it was, never an interface address.
/// A new answer is kept for the next start.
async function lookupKnowing(
  remembered: Remembered | undefined,
  look: () => Promise<IpAddr | undefined>,
): Promise<IpAddr | undefined> {
  const known = remembered?.read();
  const asked = look().then((ip) => {
    if (ip !== undefined && ip !== known) {
      remembered?.write(ip);
      if (known !== undefined) log.info("the public IP changed", { from: known, to: ip });
    }
    return ip;
  });
  if (known === undefined) return await asked;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), KNOWN_WAIT_MS);
  });
  try {
    return (await Promise.race([asked, late])) ?? known;
  } finally {
    clearTimeout(timer);
  }
}

async function lookup(): Promise<IpAddr | undefined> {
  let answer: { ok: true; text: string } | { ok: false; error: unknown };
  try {
    answer = { ok: true, text: await fetchPublicIp() };
  } catch (error) {
    answer = { ok: false, error };
  }
  const ip = answer.ok ? (parseIpAddr(answer.text.trim()) ?? undefined) : undefined;
  log.info("looked up the public IP", {
    public_ip: ip === undefined ? "None" : `Some(${ip})`,
    answer: answer.ok ? `Ok(${debugStr(answer.text)})` : `Err(${errorText(answer.error)})`,
  });
  return ip;
}

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/// `GET https://api.ipify.org` with a 5 s timeout over the whole exchange; the timeout cancels the request.
async function fetchPublicIp(): Promise<string> {
  installCryptoProvider();
  return await getText(LOOKUP_URL);
}

/// Test hooks: the roots TLS trusts besides the platform's, and a shorter total timeout.
export interface GetOptions {
  ca?: string[];
  timeoutMs?: number;
}

/// Returns `url`'s body as reqwest's `text()` does, regardless of status.
/// Decoding uses lossy UTF-8 and keeps a BOM.
/// The client matches `reqwest::Client::builder().timeout(5 s)`: no User-Agent and default redirects.
/// The 5 s timeout covers the whole exchange, including the body, and cancels it.
/// Failures are core `HttpClient` errors.
export async function getText(url: string, options: GetOptions = {}): Promise<string> {
  const client = new HttpClient({
    userAgent: null,
    timeoutMs: options.timeoutMs ?? LOOKUP_TIMEOUT_MS,
    ...(options.ca === undefined ? {} : { ca: options.ca }),
  });
  try {
    const response = await client.fetch(url);
    return LOSSY_UTF8.decode(await response.arrayBuffer());
  } finally {
    client.close();
  }
}

/// `String::from_utf8_lossy`: bad sequences become U+FFFD and a BOM stays.
const LOSSY_UTF8 = new TextDecoder("utf-8", { ignoreBOM: true });

/// `ip -j -4 addr show`, stdout as lossy UTF-8, within 5 s. Like a dropped tokio `Command::output()` future
/// (no `kill_on_drop`), a run that times out is left to finish on its own.
async function interfaceAddresses(): Promise<string> {
  const child = Bun.spawn(["ip", "-j", "-4", "addr", "show"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const elapsed = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("deadline has elapsed"));
    }, INTERFACES_TIMEOUT_MS);
  });
  try {
    const [stdout] = await Promise.race([
      Promise.all([new Response(child.stdout).arrayBuffer(), new Response(child.stderr).arrayBuffer(), child.exited]),
      elapsed,
    ]);
    return new TextDecoder("utf-8").decode(stdout);
  } finally {
    clearTimeout(timer);
  }
}

/// `#[derive(Deserialize)] struct Address`.
const AddressSchema = serde(z.object({ local: ipAddr().nullish(), scope: string().nullish() }), { name: "Address" });

/// `#[derive(Deserialize)] struct Interface`.
const InterfaceSchema = serde(
  z.object({ ifname: string(), addr_info: serde(z.array(AddressSchema), { default: true }) }),
  { name: "Interface" },
);
const InterfacesSchema = z.array(InterfaceSchema);

/// Global IPv4 addresses from `ip -j -4 addr show`, skipping loopback and container bridges.
export function parseInterfaces(json: string): IpAddr[] {
  let interfaces: z.output<typeof InterfaceSchema>[];
  try {
    interfaces = deserializeJsonText(json, InterfacesSchema);
  } catch (error) {
    // `unwrap_or_default()`.
    if (!(error instanceof SerdeError)) throw error;
    interfaces = [];
  }
  const out: IpAddr[] = [];
  for (const iface of interfaces) {
    const name = iface.ifname;
    if (VIRTUAL_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    for (const addr of iface.addr_info) {
      if (addr.scope !== "global") continue;
      // `ipAddr()` checked it with `IpAddr::from_str` and gives its Display text.
      const local = addr.local === undefined || addr.local === null ? null : parseIpAddr(addr.local);
      if (local === null || isIPv6(local)) continue;
      out.push(local);
    }
  }
  return out;
}
