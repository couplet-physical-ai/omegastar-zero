import { describe, expect, test } from "bun:test";

import { NoProxy, parseProxy, Proxies } from "./http-proxy.ts";

const where = (proxies: Proxies, url: string) => {
  const found = proxies.intercept(new URL(url));
  return found === undefined ? undefined : `${found.protocol}//${found.host}:${found.port}`;
};

// hyper-util 0.1.21's matcher tests (client/proxy/matcher.rs), the ones that do not read the OS settings.
describe("proxy matcher", () => {
  test("test_domain_matcher", () => {
    const matcher = new NoProxy(".foo.bar, bar.foo");
    for (const host of ["foo.bar", "FOO.BAR", "www.foo.bar", "WWW.FOO.BAR", "bar.foo", "Bar.foo", "www.bar.foo", "WWW.BAR.FOO"]) {
      expect(matcher.contains(host)).toBe(true);
    }
    expect(matcher.contains("notfoo.bar")).toBe(false);
    expect(matcher.contains("notbar.foo")).toBe(false);
  });

  test("test_no_proxy_wildcard", () => {
    expect(new NoProxy("*").contains("any.where")).toBe(true);
  });

  test("test_no_proxy_ip_ranges", () => {
    const noProxy = new NoProxy(".foo.bar, bar.baz,10.42.1.1/24,::1,10.124.7.8,2001::/17");
    for (const host of ["hyper.rs", "notfoo.bar", "notbar.baz", "10.43.1.1", "10.124.7.7", "[ffff:db8:a0b:12f0::1]", "[2005:db8:a0b:12f0::1]"]) {
      expect(noProxy.contains(host)).toBe(false);
    }
    for (const host of ["hello.foo.bar", "bar.baz", "foo.bar.baz", "foo.bar", "10.42.1.100", "[::1]", "[2001:db8:a0b:12f0::1]", "10.124.7.8"]) {
      expect(noProxy.contains(host)).toBe(true);
    }
  });

  test("test_all_proxy", () => {
    const proxies = new Proxies({ ALL_PROXY: "http://om.nom" });
    expect(where(proxies, "http://example.com")).toBe("http://om.nom:80");
    expect(where(proxies, "https://example.com")).toBe("http://om.nom:80");
  });

  test("test_specific_overrides_all", () => {
    const proxies = new Proxies({ ALL_PROXY: "http://no.pe", HTTP_PROXY: "http://y.ep" });
    expect(where(proxies, "https://example.com")).toBe("http://no.pe:80");
    expect(where(proxies, "http://example.com")).toBe("http://y.ep:80");
  });

  test("test_parse_no_scheme_defaults_to_http", () => {
    const proxies = new Proxies({ https_proxy: "y.ep", http_proxy: "127.0.0.1:8887" });
    expect(where(proxies, "https://example.local")).toBe("http://y.ep:80");
    expect(where(proxies, "http://example.local")).toBe("http://127.0.0.1:8887");
  });

  test("test_parse_http_auth", () => {
    expect(parseProxy("http://Aladdin:opensesame@y.ep")).toEqual({
      protocol: "http:",
      host: "y.ep",
      port: 80,
      basicAuth: "Basic QWxhZGRpbjpvcGVuc2VzYW1l",
    });
  });

  test("test_parse_http_auth_without_password", () => {
    expect(parseProxy("http://Aladdin@y.ep")?.basicAuth).toBe("Basic QWxhZGRpbjo=");
  });

  test("test_parse_http_auth_without_scheme", () => {
    expect(parseProxy("Aladdin:opensesame@y.ep")).toEqual({
      protocol: "http:",
      host: "y.ep",
      port: 80,
      basicAuth: "Basic QWxhZGRpbjpvcGVuc2VzYW1l",
    });
  });

  test("test_dont_parse_http_when_is_cgi", () => {
    const proxies = new Proxies({ REQUEST_METHOD: "GET", HTTP_PROXY: "http://never.gonna.let.you.go" });
    expect(where(proxies, "http://rick.roll")).toBeUndefined();
  });

  test("test_domain_matcher_case_insensitive / test_no_proxy_case_insensitive", () => {
    const proxies = new Proxies({ HTTP_PROXY: "http://y.ep", NO_PROXY: "example.com" });
    for (const url of ["http://example.com", "http://EXAMPLE.COM", "http://Example.com", "http://www.example.com", "http://WWW.EXAMPLE.COM", "http://Www.Example.Com"]) {
      expect(where(proxies, url)).toBeUndefined();
    }
  });

  test("upper-case names win even when empty, and a proxy that does not parse falls back to ALL_PROXY", () => {
    expect(where(new Proxies({ HTTP_PROXY: "", http_proxy: "http://low.er", ALL_PROXY: "http://all" }), "http://x")).toBe(
      "http://all:80",
    );
    expect(where(new Proxies({ HTTP_PROXY: "ftp://x", ALL_PROXY: "https://all:8443" }), "http://x")).toBe("https://all:8443");
    expect(parseProxy("socks5://u:p@s.ock")).toEqual({ protocol: "socks5:", host: "s.ock", port: 1080, basicAuth: undefined });
    expect(parseProxy("https://p%40x:%C3%A9@[::1]:3128/")).toEqual({
      protocol: "https:",
      host: "::1",
      port: 3128,
      basicAuth: `Basic ${Buffer.from("p@x:é").toString("base64")}`,
    });
  });
});
