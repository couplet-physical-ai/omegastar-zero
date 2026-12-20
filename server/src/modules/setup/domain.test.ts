import { describe, expect, spyOn, test } from "bun:test";
import net from "node:net";

import { f64, type IpAddr, parseIpAddr, settings } from "../../core/index.ts";

import type { DomainService, Found, Port, Probes, ServiceView } from "./domain.ts";
import type { Setup } from "./machine.ts";
// testing.ts stands in for modules not in this tree yet, so the setup modules load after it.
import { fixture, fixtureWithDb } from "./testing.ts";

const {
  Apply,
  addService,
  removeService,
  applyServices,
  Dropped,
  GOOGLE_SETTING,
  google,
  isPublic,
  judge,
  MEET,
  preflight,
  PROBE_TIMEOUT_MS,
  probe443,
  redirectUri,
  resolve,
  serviceViews,
  services,
  sslipName,
  switchServices,
  Wanted,
} = await import("./domain.ts");
const { SetupError } = await import("./error.ts");

function ip(text: string): IpAddr {
  const parsed = parseIpAddr(text);
  if (parsed === null) throw new Error(`not an address: ${text}`);
  return parsed;
}

function found(resolved: string[], port: Port): Found {
  return {
    domain: "work.example.com",
    expected: [ip("34.120.0.7"), ip("10.0.0.4")],
    resolved: resolved.map((text) => ip(text)),
    port,
    hostnames: [],
  };
}

describe("domain", () => {
  test("sslip names resolve to the address they spell", () => {
    expect(sslipName(ip("18.234.146.232"))).toBe("18-234-146-232.sslip.io");
    expect(sslipName(ip("2001:db8::1"))).toBe("2001-db8--1.sslip.io");
  });

  test("private and special addresses are not public", () => {
    for (const text of [
      "10.1.2.3",
      "192.168.1.1",
      "172.16.0.1",
      "127.0.0.1",
      "169.254.1.1",
      "0.0.0.0",
      "192.0.2.1",
      "100.64.0.1",
      "100.127.255.255",
      "::1",
      "::",
      "fd00::1",
      "fe80::1",
    ]) {
      expect([text, isPublic(ip(text))]).toEqual([text, false]);
    }
    for (const text of ["18.234.146.232", "100.128.0.1", "100.63.255.255", "2600::1"]) {
      expect([text, isPublic(ip(text))]).toEqual([text, true]);
    }
  });

  test("a domain pointing here with 443 open is ready without advice", () => {
    const check = judge(found(["34.120.0.7"], "open"));
    expect(check.matches).toBe(true);
    expect(check.ready).toBe(true);
    expect(check.advice).toEqual([]);
    expect(check.expected_ips).toEqual(["34.120.0.7", "10.0.0.4"]);
    expect(check.resolves_to).toEqual(["34.120.0.7"]);
    expect(check.port_443).toBe("open");
  });

  test("a missing record names the address to use and an sslip name", () => {
    const check = judge(found([], "open"));
    expect(check.matches).toBe(false);
    expect(check.ready).toBe(false);
    const advice = check.advice.join("\n");
    expect(advice).toContain("has no DNS record yet");
    expect(advice).toContain("A record for work.example.com pointing to 34.120.0.7");
    expect(advice).toContain("34-120-0-7.sslip.io");
  });

  test("a record for another address is named by kind", () => {
    const check = judge(found(["34.120.0.7", "203.0.113.9", "2001:db8::9"], "open"));
    expect(check.matches).toBe(false);
    expect(check.ready).toBe(false);
    const advice = check.advice.join("\n");
    expect(advice).toContain("an A record for 203.0.113.9");
    expect(advice).toContain("an AAAA record for 2001:db8::9");
    expect(advice).toContain("sslip.io");
  });

  test("a closed port blocks and an unknown one only warns", () => {
    const closed = judge(found(["34.120.0.7"], "closed"));
    expect(closed.matches).toBe(true);
    expect(closed.ready).toBe(false);
    expect(closed.advice.join(" ")).toContain("refused the connection");
    const unknown = judge(found(["34.120.0.7"], "unknown"));
    expect(unknown.ready).toBe(true);
    expect(unknown.advice.join(" ")).toContain("Could not confirm");
    expect(unknown.advice.join(" ")).not.toContain("sslip.io");
  });

  test("a private address suggests an uploaded certificate", () => {
    const check = judge(found(["10.0.0.4"], "open"));
    expect(check.matches).toBe(true);
    expect(check.ready).toBe(true);
    expect(check.advice.join(" ")).toContain("private address");
    const publicOne = judge(found(["10.0.0.4", "34.120.0.7"], "open"));
    expect(publicOne.advice).toEqual([]);
  });

  test("service hosts are checked but do not block", () => {
    const probed = found(["34.120.0.7"], "open");
    probed.hostnames = [
      ["chat.work.example.com", [ip("34.120.0.7")]],
      ["erp.work.example.com", []],
      ["old.work.example.com", [ip("34.120.0.7"), ip("203.0.113.1")]],
    ];
    const check = judge(probed);
    expect(check.ready).toBe(true);
    const flags = check.hostnames.map((name) => [name.name, name.matches]);
    expect(flags).toEqual([
      ["chat.work.example.com", true],
      ["erp.work.example.com", false],
      ["old.work.example.com", false],
    ]);
    const advice = check.advice.join(" ");
    expect(advice).toContain("erp.work.example.com, old.work.example.com");
    expect(advice).toContain("*.work.example.com");
    // `Check` and `NameCheck` are written in the structs' field order, every field present.
    expect(JSON.stringify(check.hostnames[1])).toBe('{"name":"erp.work.example.com","resolves_to":[],"matches":false}');
    expect(Object.keys(check)).toEqual([
      "domain",
      "expected_ips",
      "resolves_to",
      "matches",
      "port_443",
      "ready",
      "advice",
      "hostnames",
    ]);
  });

  test("no known address still advises", () => {
    const probed = found([], "unknown");
    probed.expected = [];
    const check = judge(probed);
    expect(check.ready).toBe(false);
    expect(check.advice.join(" ")).toContain("this server's address");
  });

  test("the redirect uri is keycloaks google broker endpoint", () => {
    expect(redirectUri("work.example.com", "omz")).toBe(
      "https://work.example.com/kc/realms/omz/broker/google/endpoint",
    );
  });

  test("meetings follow the request then the default", () => {
    const on = new Wanted([MEET], []);
    const off = new Wanted([], [MEET]);
    expect(Wanted.meetings(undefined, true)).toEqual(on);
    expect(Wanted.meetings(false, true)).toEqual(off);
    expect(Wanted.meetings(true, undefined)).toEqual(on);
    expect(Wanted.meetings(undefined, undefined)).toEqual(Wanted.default());
  });

  test("a later change wins over an earlier job", () => {
    const apply = new Apply();
    expect(apply.state().status).toBe("idle");
    const first = apply.begin("one");
    expect(apply.state().status).toBe("running");
    expect(apply.state().detail).toBe("one");
    const second = apply.begin("two");
    apply.finish(first, "old");
    expect(apply.state().status).toBe("running");
    apply.finish(second, new SetupError({ kind: "NotRoot" }));
    expect(apply.state().status).toBe("failed");
    expect(apply.state().detail).not.toBe("");
    const third = apply.begin("three");
    apply.finish(third, "done");
    expect(apply.state().status).toBe("done");
    expect(apply.state().detail).toBe("done");
  });

  class Fake implements DomainService {
    readonly calls: string[] = [];

    constructor(readonly name: string) {}

    id(): string {
      return this.name;
    }

    label(): string {
      return "Fake";
    }

    enabled(_setup: Setup): Promise<boolean> {
      return Promise.resolve(false);
    }

    check(_setup: Setup, domain: string): Promise<string[]> {
      return Promise.resolve([`open UDP 10000 for ${domain}`]);
    }

    enable(_setup: Setup, domain: string): Promise<void> {
      this.calls.push(`on ${domain}`);
      return Promise.resolve();
    }

    disable(_setup: Setup): Promise<void> {
      this.calls.push("off");
      return Promise.resolve();
    }
  }

  test("domain services turn on with a domain and off when asked", async () => {
    const fake = new Fake("fake-switch");
    addService(fake);
    addService(fake);
    expect(services().filter((s) => s.id() === "fake-switch").length).toBe(1);
    const fx = fixture([]);
    try {
      const on = new Wanted(["fake-switch"], []);
      expect(await applyServices(fx.setup, on)).toEqual([]);
      fx.setup.announceDomain("work.example.com");
      expect(await applyServices(fx.setup, on)).toEqual(["Fake on"]);
      const off = Wanted.allOff();
      expect(off.off).toContain("fake-switch");
      expect(await applyServices(fx.setup, off)).toEqual(["Fake off"]);
      expect(fake.calls).toEqual(["on work.example.com", "off"]);
      const view: ServiceView = { id: "fake-switch", label: "Fake", enabled: false };
      expect(await serviceViews(fx.setup)).toContainEqual(view);
      switchServices(fx.setup, on);
      while (fx.setup.apply().state().status === "running") {
        await Bun.sleep(10);
      }
      expect(fx.setup.apply().state().detail).toBe("Fake on");
      expect(fake.calls.length).toBe(3);
    } finally {
      // The registry is process-wide: leave it as it was, so a later test (or a rerun) sees no stray fake.
      removeService("fake-switch");
      await fx.cleanup();
    }
  });

  // A disconnected admin request drops the handler future. DNS lookup and port checks stop at their current waits.
  // No work after those waits runs.
  test("a dropped request stops the dns lookup and the port probe", async () => {
    const gone = new AbortController();
    gone.abort();
    await expect(resolve("w2.example.invalid", gone.signal)).rejects.toBeInstanceOf(Dropped);
    const lookup = new AbortController();
    const looking = resolve("w2.example.invalid", lookup.signal);
    lookup.abort();
    await expect(looking).rejects.toBeInstanceOf(Dropped);

    const sockets: net.Socket[] = [];
    const original = net.connect;
    const connect = spyOn(net, "connect").mockImplementation(((...args: Parameters<typeof net.connect>) => {
      const socket = original(...args);
      sockets.push(socket);
      return socket;
    }) as typeof net.connect);
    try {
      // 203.0.113.7 (TEST-NET-3) never answers, so the probe waits until its 3 seconds are up or the request goes.
      const probe = new AbortController();
      const started = performance.now();
      const probing = probe443("203.0.113.7", probe.signal);
      setTimeout(() => probe.abort(), 100);
      await expect(probing).rejects.toBeInstanceOf(Dropped);
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(sockets.length).toBe(1);
      expect(sockets[0]?.destroyed).toBe(true);
    } finally {
      connect.mockRestore();
    }

    class Checking extends Fake {
      override check(setup: Setup, domain: string): Promise<string[]> {
        this.calls.push(`check ${domain}`);
        return super.check(setup, domain);
      }
    }
    const fake = new Checking("fake-dropped");
    addService(fake);
    const fx = fixture([]);
    try {
      const request = new AbortController();
      const checking = preflight(fx.setup, "w2.example.invalid", new Wanted(["fake-dropped"], []), request.signal);
      setTimeout(() => request.abort(), 100);
      await expect(checking).rejects.toBeInstanceOf(Dropped);
      expect(fake.calls).toEqual([]);
      // The same checks with the request still there run to the end.
      const done = await preflight(fx.setup, "w2.example.invalid", new Wanted(["fake-dropped"], []));
      expect(done.advice).toContain("open UDP 10000 for w2.example.invalid");
      expect(fake.calls).toEqual(["check w2.example.invalid"]);
    } finally {
      removeService("fake-dropped");
      await fx.cleanup();
    }
  }, 30_000);

  test("the domain check waits for its slowest lookup, not for all of them in turn", async () => {
    const fx = fixture([]);
    try {
      const prefixes = ["chat", "meet", "drive", "crm", "erp", "sign"];
      fx.setup.setHostnames(prefixes.map((prefix, i) => ({ service: prefix, prefix, upstream: "10.0.0.5:8080", port: 7446 + i })));
      // Every lookup and the port probe take the whole time a probe may take, and then find nothing.
      const asked: string[] = [];
      const slow: Probes = {
        resolve: async (name) => {
          asked.push(name);
          await Bun.sleep(PROBE_TIMEOUT_MS);
          return [];
        },
        probe443: async (target) => {
          asked.push(`443 ${target}`);
          await Bun.sleep(PROBE_TIMEOUT_MS);
          return "unknown";
        },
      };
      const started = performance.now();
      const check = await preflight(fx.setup, "work.example.com", new Wanted([], []), undefined, slow);
      const took = performance.now() - started;
      expect(took).toBeGreaterThanOrEqual(PROBE_TIMEOUT_MS - 50);
      expect(took).toBeLessThan(PROBE_TIMEOUT_MS * 1.5);
      expect(asked.toSorted()).toEqual(
        ["443 203.0.113.7", "work.example.com", ...prefixes.map((prefix) => `${prefix}.work.example.com`)].toSorted(),
      );
      expect(check.port_443).toBe("unknown");
      expect(check.matches).toBe(false);
      expect(check.hostnames.map((name) => [name.name, name.matches])).toEqual(
        prefixes.map((prefix) => [`${prefix}.work.example.com`, false]),
      );
    } finally {
      await fx.cleanup();
    }
  }, 60_000);

  test("the port is probed on the address the domain points to", async () => {
    const fx = fixture([]);
    try {
      fx.setup.hosts().push(ip("10.0.0.4"));
      const probed: string[] = [];
      const probes: Probes = {
        resolve: (name) => Promise.resolve(name === "work.example.com" ? [ip("10.0.0.4")] : []),
        probe443: (target) => {
          probed.push(target);
          return Promise.resolve(target === "10.0.0.4" ? "open" : "closed");
        },
      };
      const check = await preflight(fx.setup, "work.example.com", new Wanted([], []), undefined, probes);
      expect(check.port_443).toBe("open");
      expect(probed.at(-1)).toBe("10.0.0.4");
      // A domain that points nowhere here has the server's main address probed.
      probed.length = 0;
      const away: Probes = { ...probes, resolve: () => Promise.resolve([ip("198.51.100.1")]) };
      const elsewhere = await preflight(fx.setup, "work.example.com", new Wanted([], []), undefined, away);
      expect(elsewhere.port_443).toBe("closed");
      expect(probed).toEqual(["203.0.113.7"]);
    } finally {
      await fx.cleanup();
    }
  });

  // The database returns settings as serde's `Value`; a stored `1.0` is an f64.
  // Google sign-in accepts only a JSON boolean, and the realm accepts only a string.
  test("google sign-in is on only for a stored true", async () => {
    const made = await fixtureWithDb([]);
    if (made === undefined) return;
    const [fx, db] = made;
    try {
      const pool = fx.setup.app().db().sql;
      await settings.set(pool, GOOGLE_SETTING, f64(1));
      await settings.set(pool, "access.realm", f64(1));
      expect(await google(fx.setup.app(), "work.example.com")).toEqual({
        enabled: false,
        redirect_uri: "https://work.example.com/kc/realms/omz/broker/google/endpoint",
      });
      await settings.set(pool, GOOGLE_SETTING, true);
      await settings.set(pool, "access.realm", "corp");
      expect(await google(fx.setup.app(), "work.example.com")).toEqual({
        enabled: true,
        redirect_uri: "https://work.example.com/kc/realms/corp/broker/google/endpoint",
      });
      expect(await google(fx.setup.app(), undefined)).toEqual({ enabled: true, redirect_uri: null });
    } finally {
      await fx.cleanup();
      await db.drop();
    }
  }, 30_000);
});
