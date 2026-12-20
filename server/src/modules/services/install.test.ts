
import { describe, expect, test } from "bun:test";

import { Config, parseIpAddr, SocketAddr } from "../../core/index.ts";
import {
  internalAddrs,
  internalUrl,
  network,
  personName,
  pickPort,
  pluginId,
  podUrl,
  serviceEmail,
  statusText,
  tokenScopes,
} from "./install.ts";
import type { Kind } from "./runtime.ts";

function ip(text: string): string {
  const parsed = parseIpAddr(text);
  if (parsed === null) throw new Error(`not an IP address: ${text}`);
  return parsed;
}

function addr(text: string): SocketAddr {
  const parsed = SocketAddr.parse(text);
  if (parsed === null) throw new Error(`not a socket address: ${text}`);
  return parsed;
}

function texts(addrs: SocketAddr[]): string[] {
  return addrs.map((a) => a.toString());
}

const SYSTEMD: Kind = { kind: "Systemd", binary: "/p" };
const K3S: Kind = { kind: "K3s", image: "x/p:1" };

describe("install", () => {
  test("pods_reach_the_server_at_the_daemon_s_address_and_internal_port", () => {
    const config = Config.default();
    expect(podUrl(config)).toBeNull();
    config.runtime.daemonAddress = ip("127.0.0.1");
    expect(podUrl(config)).toBeNull();
    config.runtime.daemonAddress = ip("192.0.2.5");
    expect(podUrl(config)).toBe("http://192.0.2.5:7480");
    config.services.internalPort = 7580;
    config.runtime.daemonAddress = ip("2001:db8::5");
    expect(podUrl(config)).toBe("http://[2001:db8::5]:7580");
  });

  test("modules_on_k3s_reach_the_server_at_the_daemon_s_address", () => {
    const config = Config.default();
    const loopback = addr("127.0.0.1:7480");
    expect(texts(internalAddrs(config))).toEqual(texts([loopback]));
    config.runtime.daemonAddress = ip("192.0.2.5");
    const daemon = addr("192.0.2.5:7480");
    expect(texts(internalAddrs(config))).toEqual(texts([loopback, daemon]));
    config.runtime.daemonAddress = ip("127.0.0.1");
    expect(texts(internalAddrs(config))).toEqual(texts([loopback]));
    config.runtime.daemonAddress = undefined;
    expect(texts(internalAddrs(config))).toEqual(texts([loopback]));
    const host: [string, string] = ["127.0.0.1", "http://127.0.0.1:7480"];
    expect(network(null, config)).toEqual(host);
    expect(network(SYSTEMD, config)).toEqual(host);
    expect(network(K3S, config)).toEqual(["0.0.0.0", "http://host.containers.internal:7480"]);
  });

  test("the_internal_port_moves_every_address_modules_reach_the_server_at", () => {
    const config = Config.default();
    config.services.internalPort = 7580;
    expect(internalUrl(config)).toBe("http://127.0.0.1:7580");
    const loopback = addr("127.0.0.1:7580");
    expect(texts(internalAddrs(config))).toEqual(texts([loopback]));
    expect(network(SYSTEMD, config)).toEqual(["127.0.0.1", "http://127.0.0.1:7580"]);
    config.runtime.daemonAddress = ip("192.0.2.5");
    const daemon = addr("192.0.2.5:7580");
    expect(texts(internalAddrs(config))).toEqual(texts([loopback, daemon]));
    expect(network(K3S, config)).toEqual(["0.0.0.0", "http://host.containers.internal:7580"]);
  });

  test("module_accounts_live_under_a_domain_that_never_receives_mail", () => {
    expect(serviceEmail("hello")).toBe("hello@service.invalid");
  });

  test("module_accounts_get_names_keycloak_accepts", () => {
    expect(personName("Hello")).toBe("Hello");
    expect(personName("Procure (beta) & AP!")).toBe("Procure beta AP");
    expect(personName("a\u{7}b  c")).toBe("ab c");
    expect(personName("(){}")).toBe("Service");
  });

  test("plugin_ids_fit_the_platform_s_pattern", () => {
    expect(pluginId("hello")).toBe("service.hello");
    expect(pluginId("open_procure")).toBe("service.open-procure");
  });

  test("module_tokens_hold_their_module_and_the_shared_services", () => {
    expect(tokenScopes("hello")).toEqual([
      "hello:admin",
      "hello:write",
      "hello:read",
      "people:read",
      "notify:send",
      "chat:read",
      "chat:write",
      "connections:read",
    ]);
  });

  test("ports_prefer_the_manifest_and_skip_taken_ones", () => {
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const busy = listener.port;
    const picked = pickPort(busy, []);
    expect(picked).not.toBeNull();
    expect(picked! >= 17500 && picked! <= 17999).toBe(true);
    listener.stop(true);
    expect(pickPort(busy, [])).toBe(busy);
    expect(pickPort(busy, [busy])).not.toBe(busy);
    expect(pickPort(null, [picked!])).not.toBe(picked);
  });

  // Reason phrases come from node's `STATUS_CODES` (wording may differ from the `http` crate's: release note).
  test("status_text_names_the_reason", () => {
    expect(statusText(404)).toBe("404 Not Found");
    expect(statusText(502)).toBe("502 Bad Gateway");
    expect(statusText(299)).toBe("299 <unknown status code>");
  });
});
