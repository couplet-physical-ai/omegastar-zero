//! Proxy selection follows hyper-util's environment matcher.
//! It checks `HTTP_PROXY` and `HTTPS_PROXY` before `ALL_PROXY`, with uppercase names first.
//! Values without a scheme use `http://`.
//! `NO_PROXY` matches addresses and CIDR ranges with `net.BlockList`; `*` matches every name.
//! A domain matches itself and its subdomains, with or without a leading dot.
//! The `node:http` Agent's `proxyEnv` option implements the tunnel.

import net from "node:net";

type Env = Record<string, string | undefined>;

/// `NO_PROXY`: addresses and subnets, `*` (names only), and domains with their subdomains.
export class NoProxy {
  readonly #ips = new net.BlockList();
  readonly #domains: string[] = [];

  constructor(list: string) {
    for (const raw of list.split(",")) {
      const part = raw.trim().toLowerCase();
      const [address = "", prefix, extra] = part.split("/");
      const family = net.isIP(address) === 4 ? "ipv4" : net.isIP(address) === 6 ? "ipv6" : undefined;
      if (family !== undefined && extra === undefined && (prefix === undefined || /^\d{1,3}$/.test(prefix))) {
        try {
          if (prefix === undefined) this.#ips.addAddress(address, family);
          else this.#ips.addSubnet(address, Number(prefix), family);
          continue;
        } catch {
          // A prefix longer than the address: a name, as hyper-util reads it.
        }
      }
      if (part !== "") this.#domains.push(part);
    }
  }

  /// Whether `host` (a name, or an address, IPv6 with or without brackets) bypasses the proxy.
  contains(host: string): boolean {
    const bare = (host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host).toLowerCase();
    const family = net.isIP(bare);
    if (family !== 0) return this.#ips.check(bare, family === 4 ? "ipv4" : "ipv6");
    return this.#domains.some((d) => d === "*" || bare === d.replace(/^\./, "") || bare.endsWith(d.startsWith(".") ? d : `.${d}`));
  }
}

function firstEnv(env: Env, names: string[]): string | undefined {
  for (const name of names) if (env[name] !== undefined) return env[name];
  return undefined;
}

/// A proxy URL accepted by the Agent, with its scheme in lowercase.
/// A missing scheme becomes `http://`.
/// Returns `undefined` for invalid URLs or schemes the Agent does not proxy.
export function parseProxy(value: string | undefined): string | undefined {
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(value ?? "")?.[1];
  const text = scheme === undefined ? `http://${value ?? ""}` : `${scheme.toLowerCase()}${(value ?? "").slice(scheme.length)}`;
  if (!/^(https?|socks4a?|socks5h?):\/\/./.test(text) || !URL.canParse(text)) return undefined;
  return new URL(text).hostname === "" ? undefined : text;
}

/// The proxies of one client, read once when it is built, as reqwest does.
export class Proxies {
  readonly #http: string | undefined;
  readonly #https: string | undefined;
  readonly #no: NoProxy;

  constructor(env: Env = process.env) {
    const all = parseProxy(firstEnv(env, ["ALL_PROXY", "all_proxy"]));
    this.#http = parseProxy(firstEnv(env, ["HTTP_PROXY", "http_proxy"])) ?? all;
    this.#https = parseProxy(firstEnv(env, ["HTTPS_PROXY", "https_proxy"])) ?? all;
    this.#no = new NoProxy(firstEnv(env, ["NO_PROXY", "no_proxy"]) ?? "");
  }

  /// The proxy URL for `url`, if any.
  intercept(url: URL): string | undefined {
    if (this.#no.contains(url.hostname)) return undefined;
    return url.protocol === "https:" ? this.#https : url.protocol === "http:" ? this.#http : undefined;
  }
}
