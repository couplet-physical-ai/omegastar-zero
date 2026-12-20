import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { asDomainCheck, asDomainState, type DomainCheck, isDomainName, normalizeDomain } from "../api/server";
import { ToastProvider } from "../ui";
import {
  certificateLine,
  daysLeft,
  domainStatusLine,
  expiryTone,
  googleRedirect,
  hostLine,
  looksLikeCertificate,
  looksLikeKey,
  preflightLines,
  preflightVerdict,
  settling,
} from "./domain";
import { Preflight } from "./DomainDialogs";

const base: DomainCheck = {
  domain: "work.example.com",
  expected_ips: ["203.0.113.7"],
  resolves_to: ["203.0.113.7"],
  matches: true,
  port_443: "open",
  ready: true,
  advice: [],
  names: [],
};

const render = (check: DomainCheck) =>
  renderToStaticMarkup(
    <ToastProvider>
      <Preflight check={check} />
    </ToastProvider>,
  );

/** Each service host of a domain answer as its state and the label the list shows. */
function hostStates(hostnames: unknown[]): string[][] {
  return asDomainState({ hostnames }).hostnames.map((host) => [host.status, hostLine(host).label]);
}

describe("preflight lines", () => {
  it("is all green when DNS points here and port 443 is open", () => {
    const lines = preflightLines(base);
    expect(lines.map((line) => line.tone)).toEqual(["ok", "ok"]);
    expect(lines[0]?.detail).toContain("203.0.113.7");
    expect(preflightVerdict(base).tone).toBe("ok");
  });

  it("says the record is missing and which address to point it at", () => {
    const [dns] = preflightLines({ ...base, resolves_to: [], matches: false, ready: false });
    expect(dns).toMatchObject({ tone: "error", label: "Not in DNS yet" });
    expect(dns?.detail).toContain("points to 203.0.113.7");
  });

  it("names both addresses when DNS points elsewhere", () => {
    const [dns] = preflightLines({ ...base, resolves_to: ["198.51.100.4"], matches: false, ready: false });
    expect(dns).toMatchObject({ tone: "error", label: "DNS points elsewhere" });
    expect(dns?.detail).toContain("198.51.100.4");
    expect(dns?.detail).toContain("203.0.113.7");
  });

  it.each([
    ["open", "ok", "Port 443 is open"],
    ["closed", "error", "Port 443 is closed"],
    ["unknown", "neutral", "Port 443 not tested"],
  ] as const)("port 443 %s", (port, tone, label) => {
    expect(preflightLines({ ...base, port_443: port })[1]).toMatchObject({ tone, label });
  });

  it("adds a line per service host name and suggests a wildcard for a missing one", () => {
    const lines = preflightLines({
      ...base,
      names: [
        { name: "chat.work.example.com", resolves_to: ["203.0.113.7"], matches: true },
        { name: "erp.work.example.com", resolves_to: [], matches: false },
      ],
    });
    expect(lines).toHaveLength(4);
    expect(lines[2]).toMatchObject({ tone: "ok", label: "chat.work.example.com" });
    expect(lines[3]?.tone).toBe("warn");
    expect(lines[3]?.detail).toContain("*.work.example.com");
  });
});

describe("the preflight panel", () => {
  it("renders a ready check as dots and words, without next steps", () => {
    const html = render(base);
    expect(html).toContain("Ready. The server can get a certificate");
    expect(html).toContain("ui-tone--ok");
    expect(html).not.toContain("Next steps");
  });

  it("renders a failing check with the verdict, the failures and the server's next steps in order", () => {
    const html = render({
      ...base,
      resolves_to: [],
      matches: false,
      port_443: "closed",
      ready: false,
      advice: ["Add an A record for work.example.com pointing to 203.0.113.7.", "Open TCP port 443."],
    });
    expect(html).toContain("Not ready yet");
    expect(html).toContain("Not in DNS yet");
    expect(html).toContain("Port 443 is closed");
    expect(html.match(/ui-tone--error/g)?.length).toBe(2);
    expect(html).toContain("<ol><li>Add an A record");
    expect(html.indexOf("Add an A record")).toBeLessThan(html.indexOf("Open TCP port 443."));
  });

  it("never uses a colored box: status is only dots and words", () => {
    const html = render({ ...base, ready: false, matches: false, resolves_to: [] });
    expect(html).not.toMatch(/style="[^"]*(border|background)/);
  });
});

describe("domain status", () => {
  it.each([
    ["none", "neutral", "No domain"],
    ["checking", "info", "Checking DNS"],
    ["issuing", "info", "Getting a certificate"],
    ["active", "ok", "Active"],
    ["error", "error", "Needs attention"],
  ] as const)("%s", (status, tone, label) => {
    expect(domainStatusLine({ domain: "work.example.com", status, error: null })).toMatchObject({ tone, label });
  });

  it("shows the server's error message", () => {
    expect(domainStatusLine({ domain: "x.example.com", status: "error", error: { code: "acme", message: "Rate limited by Let's Encrypt" } }).detail).toBe(
      "Rate limited by Let's Encrypt",
    );
  });

  it("keeps polling only while checking or issuing", () => {
    expect([settling("checking"), settling("issuing"), settling("active"), settling("none"), settling("error")]).toEqual([true, true, false, false, false]);
  });
});

describe("reading the domain answers", () => {
  it("fills defaults for an empty answer", () => {
    expect(asDomainState({})).toEqual({
      domain: null,
      status: "none",
      certificate: null,
      public_ip: null,
      error: null,
      google: { enabled: false, redirect_uri: null },
      hostnames: [],
      services: [],
      apply: { status: "idle", detail: "" },
    });
  });

  it("reads a full answer", () => {
    const state = asDomainState({
      domain: "work.example.com",
      status: "active",
      certificate: { source: "acme", names: ["work.example.com"], issuer: "R11", not_after: "2027-03-01T00:00:00Z" },
      public_ip: "203.0.113.7",
      error: null,
      google: { enabled: true, redirect_uri: "https://work.example.com/kc/realms/omz/broker/google/endpoint" },
      hostnames: [
        {
          service: "chat",
          prefix: "chat",
          upstream: "chat.omz.svc:9991",
          url: "https://chat.work.example.com",
          certificate: { status: "active", not_after: null },
        },
      ],
      apply: { status: "running", detail: "turning on Meetings" },
      services: [{ id: "meet", label: "Meetings", enabled: true }, { label: "No id" }, { id: "x", enabled: "yes" }],
    });
    expect(state.certificate?.source).toBe("acme");
    expect(state.apply).toEqual({ status: "running", detail: "turning on Meetings" });
    expect(state.services).toEqual([
      { id: "meet", label: "Meetings", enabled: true },
      { id: "x", label: "x", enabled: false },
    ]);
    expect(asDomainState({ apply: { status: "later" } }).apply.status).toBe("idle");
    expect(state.hostnames[0]).toEqual({ service: "chat", prefix: "chat", upstream: "chat.omz.svc:9991", url: "https://chat.work.example.com", port: null, status: "active" });
  });

  it("reads a check answer and keeps unknown port states unknown", () => {
    expect(asDomainCheck({ domain: "a.example.com", port_443: "maybe" }).port_443).toBe("unknown");
    expect(asDomainCheck({ names: [{ name: "chat.a.example.com", resolves_to: ["1.2.3.4"], matches: true }, {}] }).names).toHaveLength(1);
  });
});

describe("domain names", () => {
  it.each([
    ["  Work.Example.com. ", "work.example.com"],
    ["https://work.example.com/settings", "work.example.com"],
    ["work.example.com:443", "work.example.com"],
  ])("normalizes %s", (input, expected) => {
    expect(normalizeDomain(input)).toBe(expected);
  });

  it.each([
    ["work.example.com", true],
    ["a.b.example.co.uk", true],
    ["203.0.113.7", false],
    ["localhost", false],
    ["-bad.example.com", false],
    ["work.example.123", false],
  ])("%s is a domain: %s", (name, expected) => {
    expect(isDomainName(name)).toBe(expected);
  });
});

describe("certificates, hosts and Google", () => {
  it("describes each certificate source", () => {
    expect(certificateLine({ source: "self_signed", names: [], issuer: "", not_after: null }).tone).toBe("neutral");
    expect(certificateLine({ source: "acme", names: [], issuer: "", not_after: null }).label).toBe("Let's Encrypt");
    expect(certificateLine({ source: "custom", names: [], issuer: "", not_after: null }).label).toBe("Your own certificate");
    expect(certificateLine(null).label).toBe("Unknown");
  });

  it("warns two weeks before expiry", () => {
    const now = Date.parse("2026-12-16T00:00:00Z");
    expect(daysLeft("2026-12-26T00:00:00Z", now)).toBe(10);
    expect(expiryTone(10)).toBe("warn");
    expect(expiryTone(60)).toBe("ok");
    expect(expiryTone(-1)).toBe("error");
    expect(daysLeft(null)).toBeNull();
  });

  it("reads a service host's state from its certificate, or its own port without a domain", () => {
    const entry = { service: "erp", prefix: "erp", upstream: "10.0.0.5:8080", port: 7446 };
    expect(
      hostStates([
        { ...entry, host: "erp.work.example.com", url: "https://erp.work.example.com", certificate: { status: "active", not_after: null } },
        { ...entry, host: "erp.work.example.com", url: "https://erp.work.example.com", certificate: { status: "issuing", not_after: null } },
        { ...entry, host: "erp.work.example.com", url: "https://erp.work.example.com", certificate: { status: "error", not_after: null } },
        { ...entry, host: null, url: "https://203.0.113.7:7446", certificate: null },
      ]),
    ).toEqual([
      ["active", "Active"],
      ["issuing", "Getting a certificate"],
      ["error", "Needs attention"],
      ["port", "On its own port"],
    ]);
  });

  it("shows a service host name or its port", () => {
    expect(hostLine({ service: "chat", prefix: "chat", upstream: null, url: "https://chat.work.example.com", port: null, status: "active" })).toMatchObject({
      tone: "ok",
      detail: "https://chat.work.example.com",
    });
    expect(hostLine({ service: "chat", prefix: "chat", upstream: null, url: null, port: 7444, status: "port" })).toMatchObject({ tone: "neutral", detail: "port 7444" });
  });

  it("prefers the server's redirect URI", () => {
    expect(googleRedirect({ domain: "w.example.com", google: { enabled: false, redirect_uri: "https://w.example.com/custom" } })).toBe("https://w.example.com/custom");
    expect(googleRedirect({ domain: "w.example.com", google: { enabled: false, redirect_uri: null } })).toBe(
      "https://w.example.com/kc/realms/omz/broker/google/endpoint",
    );
    expect(googleRedirect({ domain: null, google: { enabled: false, redirect_uri: null } })).toBeNull();
  });

  it("recognizes PEM blocks", () => {
    expect(looksLikeCertificate("-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----")).toBe(true);
    expect(looksLikeKey("-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----")).toBe(true);
    expect(looksLikeKey("-----BEGIN EC PRIVATE KEY-----\nMHc\n-----END EC PRIVATE KEY-----")).toBe(true);
    expect(looksLikeCertificate("hello")).toBe(false);
  });
});
