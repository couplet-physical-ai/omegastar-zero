//! The proxies reqwest 0.13.5 takes from the environment (hyper-util 0.1.21's `Matcher::from_env`):
//! `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY`, upper case first, ignored when `REQUEST_METHOD` is set
//! (a CGI process). A destination goes through the proxy for its scheme unless `NO_PROXY` names it.

import net from "node:net";

/// Where requests to one destination go instead.
export interface Intercept {
  /// `http:` or `https:` (the connection to the proxy), or a SOCKS scheme, which this client cannot use.
  protocol: string;
  /// Host name or address, without IPv6 brackets.
  host: string;
  port: number;
  /// `Basic …` from the proxy URL's user and password, percent-decoded.
  basicAuth: string | undefined;
}

type Env = Record<string, string | undefined>;

function firstEnv(env: Env, names: string[]): string {
  for (const name of names) {
    const value = env[name];
    if (value !== undefined) return value;
  }
  return "";
}

/// `parse_env_uri`: a proxy URL, `http` when it has no scheme, its `user:password@` as Basic credentials;
/// `undefined` when it does not parse or names another scheme.
export function parseProxy(value: string): Intercept | undefined {
  const match = /^(?:([A-Za-z][A-Za-z0-9+.-]*):\/\/)?([^/?#]*)/.exec(value);
  const scheme = (match?.[1] ?? "http").toLowerCase();
  const authority = match?.[2] ?? "";
  if (!["http", "https", "socks4", "socks4a", "socks5", "socks5h"].includes(scheme) || authority === "") return undefined;
  const at = authority.indexOf("@");
  const hostPort = at < 0 ? authority : authority.slice(at + 1);
  let url: URL;
  try {
    url = new URL(`http://${hostPort}`);
  } catch {
    return undefined;
  }
  if (url.hostname === "" || url.username !== "" || url.password !== "") return undefined;
  let basicAuth: string | undefined;
  if (at >= 0 && (scheme === "http" || scheme === "https")) {
    const userinfo = authority.slice(0, at);
    const colon = userinfo.indexOf(":");
    const user = percentDecodeLossy(colon < 0 ? userinfo : userinfo.slice(0, colon));
    const password = colon < 0 ? "" : percentDecodeLossy(userinfo.slice(colon + 1));
    basicAuth = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
  }
  const fallback = scheme === "http" ? 80 : scheme === "https" ? 443 : 1080;
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  const explicit = /:(\d+)$/.exec(hostPort)?.[1];
  return { protocol: `${scheme}:`, host, port: explicit === undefined ? fallback : Number(explicit), basicAuth };
}

/// `percent_decode_str(…).decode_utf8_lossy()`.
function percentDecodeLossy(text: string): string {
  return percentDecode(text, false) ?? "";
}

/// `percent_decode(…)` then `decode_utf8` (`undefined` for bad UTF-8 when `fatal`) or `decode_utf8_lossy`.
export function percentDecode(text: string, fatal: boolean): string | undefined {
  const bytes: number[] = [];
  const raw = Buffer.from(text, "utf8");
  for (let i = 0; i < raw.length; i += 1) {
    const byte = raw[i] ?? 0;
    const hex = raw.subarray(i + 1, i + 3).toString("latin1");
    if (byte === 0x25 && /^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      i += 2;
    } else {
      bytes.push(byte);
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal }).decode(new Uint8Array(bytes));
  } catch {
    return undefined;
  }
}

/// An address as a number and its bit length, for subnet checks.
function addressBits(address: string): [bigint, number] | undefined {
  const family = net.isIP(address);
  if (family === 4) {
    return [address.split(".").reduce((value, part) => (value << 8n) | BigInt(Number(part)), 0n), 32];
  }
  if (family !== 6) return undefined;
  let text = address;
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)?.[1];
  if (v4 !== undefined) {
    const parts = v4.split(".").map(Number);
    text = `${text.slice(0, -v4.length)}${(((parts[0] ?? 0) << 8) | (parts[1] ?? 0)).toString(16)}:${(((parts[2] ?? 0) << 8) | (parts[3] ?? 0)).toString(16)}`;
  }
  const [head = "", tail] = text.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  return [groups.reduce((value, group) => (value << 16n) | BigInt(Number.parseInt(group, 16)), 0n), 128];
}

type IpRule = { bits: bigint; width: number; prefix: number };

/// `NoProxy`: addresses and subnets, `*`, and domains that also cover their subdomains (a leading dot or not).
export class NoProxy {
  readonly #ips: IpRule[] = [];
  readonly #domains: string[] = [];

  constructor(list: string) {
    for (const raw of list.split(",")) {
      const part = raw.trim();
      const slash = part.indexOf("/");
      const address = slash < 0 ? part : part.slice(0, slash);
      const parsed = addressBits(address);
      const prefixText = slash < 0 ? undefined : part.slice(slash + 1);
      if (parsed !== undefined && (prefixText === undefined || /^\d{1,3}$/.test(prefixText))) {
        const prefix = prefixText === undefined ? parsed[1] : Number(prefixText);
        if (prefix <= parsed[1]) {
          this.#ips.push({ bits: parsed[0], width: parsed[1], prefix });
          continue;
        }
      }
      if (part !== "") this.#domains.push(part);
    }
  }

  /// Whether `host` (a name, or an address, IPv6 with or without brackets) bypasses the proxy.
  contains(host: string): boolean {
    const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    const parsed = addressBits(bare);
    if (parsed !== undefined) {
      const [bits, width] = parsed;
      return this.#ips.some((rule) => {
        if (rule.width !== width) return false;
        const shift = BigInt(width - rule.prefix);
        return bits >> shift === rule.bits >> shift;
      });
    }
    const domain = bare.toLowerCase();
    for (const rule of this.#domains) {
      const d = rule.toLowerCase();
      if (d === domain || (d.startsWith(".") && d.slice(1) === domain)) return true;
      if (domain.length >= d.length && domain.endsWith(d)) {
        if (d.startsWith(".")) return true;
        if (domain[domain.length - d.length - 1] === ".") return true;
      } else if (d === "*") {
        return true;
      }
    }
    return false;
  }
}

/// The proxies of one client, read once when it is built, as reqwest does.
export class Proxies {
  readonly #http: Intercept | undefined;
  readonly #https: Intercept | undefined;
  readonly #no: NoProxy;

  constructor(env: Env = process.env) {
    if (env["REQUEST_METHOD"] !== undefined) {
      this.#http = undefined;
      this.#https = undefined;
      this.#no = new NoProxy("");
      return;
    }
    const all = parseProxy(firstEnv(env, ["ALL_PROXY", "all_proxy"]));
    this.#http = parseProxy(firstEnv(env, ["HTTP_PROXY", "http_proxy"])) ?? all;
    this.#https = parseProxy(firstEnv(env, ["HTTPS_PROXY", "https_proxy"])) ?? all;
    this.#no = new NoProxy(firstEnv(env, ["NO_PROXY", "no_proxy"]));
  }

  /// The proxy for `url`, if any.
  intercept(url: URL): Intercept | undefined {
    if (this.#no.contains(url.hostname)) return undefined;
    if (url.protocol === "http:") return this.#http;
    if (url.protocol === "https:") return this.#https;
    return undefined;
  }
}
