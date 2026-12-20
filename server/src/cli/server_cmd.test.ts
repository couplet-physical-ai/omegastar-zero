import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  apiWords,
  checkSummary,
  type DomainCommand,
  domainSummary,
  failure,
  hostnameLine,
  rotatedNotice,
  type ServerCommand,
  settled,
  toRequest,
  waitFor,
} from "./server_cmd.ts";

/** The JSON body of a request: `Payload::Json(body)`, nothing for a form or no body. */
function jsonBody(body: unknown): unknown {
  if (body === undefined || body === null) {
    return undefined;
  }
  if (typeof body === "object" && "kind" in body) {
    const payload = body as { kind: string; value?: unknown };
    return payload.kind === "Json" ? payload.value : undefined;
  }
  return body;
}

function sent(command: ServerCommand): [string, string, unknown] {
  const req = toRequest(command);
  return [req.method, req.uri, jsonBody(req.body)];
}

function domain(command: DomainCommand): ServerCommand {
  return { kind: "Domain", command };
}

function set(meetings: boolean | undefined): ServerCommand {
  return domain({
    kind: "Set",
    domain: "work.example.com",
    skipChecks: true,
    noMeetings: meetings === false,
    meetings: meetings === true,
    noWait: false,
    timeout: 5,
  });
}

const hostnamesList: ServerCommand = { kind: "Hostnames", command: { kind: "List" } };

const googleCommand = (secret: string | undefined): ServerCommand => ({
    kind: "Google",
    command: secret === undefined ? { kind: "Set", clientId: "id" } : { kind: "Set", clientId: "id", clientSecret: secret },
});

function domainView(): Record<string, unknown> {
  return {
    domain: "work.example.com",
    status: "active",
    public_url: "https://work.example.com",
    public_ip: "203.0.113.7",
    fingerprint: "ab12",
    certificate: {
      source: "acme",
      issuer: "R11",
      names: ["work.example.com"],
      not_after: "2027-03-16T00:00:00Z",
    },
    custom_certificate: null,
    error: null,
    google: { enabled: false, redirect_uri: "https://work.example.com/kc/realms/omz/broker/google/endpoint" },
    apply: { status: "done", detail: "services use https://work.example.com" },
    services: [{ id: "meet", label: "Meetings", enabled: true }],
    hostnames: [
      {
        service: "erp",
        prefix: "erp",
        upstream: "10.0.0.5:8080",
        port: 7446,
        host: "erp.work.example.com",
        url: "https://erp.work.example.com",
        certificate: { status: "active", not_after: null },
      },
    ],
  };
}

describe("server_cmd", () => {
  test("other server operations go to the generated commands", () => {
    // The parsing half (`server runtime logs zulip --lines 5` is `Api`) lives in the clap tests.
    const parsed: ServerCommand = { kind: "Api", value: ["runtime", "logs", "zulip", "--lines", "5"] };
    expect(apiWords(parsed.kind === "Api" ? parsed.value : [])).toEqual([
      "server",
      "runtime",
      "logs",
      "zulip",
      "--lines",
      "5",
    ]);
    expect(() => toRequest(parsed)).toThrow();
    expect(waitFor(parsed)).toBeUndefined();
  });

  test("a service host line shows its certificate only when it has one", () => {
    const host: Record<string, unknown> = {
      service: "chat",
      url: "https://203.0.113.7:7446",
      upstream: "127.0.0.1:9991",
      port: 7446,
      certificate: null,
    };
    expect(hostnameLine(host)).toBe("  chat         https://203.0.113.7:7446 -> 127.0.0.1:9991 (port 7446)");
    const issued = { ...host, certificate: { status: "active" } };
    expect(hostnameLine(issued).endsWith("(port 7446), certificate active")).toBe(true);
  });

  test("a domain that is not ready or a change that ends in an error fails the command", () => {
    const check = domain({ kind: "Check", domain: "work.example.com", noMeetings: false });
    const notReady = { domain: "work.example.com", ready: false };
    expect(failure(check, notReady)).toBe("work.example.com is not ready for the server");
    expect(failure(check, { ready: true })).toBeUndefined();
    const done = { domain: "w", status: "active", apply: { status: "done" } };
    expect(failure(set(undefined), done)).toBeUndefined();
    const refused = {
      domain: "w",
      status: "error",
      error: { code: "acme_failed", message: "refused" },
      apply: { status: "done" },
    };
    expect(failure(set(undefined), refused)).toBe("no certificate for w: refused");
    const stuck = { status: "none", apply: { status: "failed", detail: "Keycloak is down" } };
    const remove = domain({ kind: "Remove", noWait: false, timeout: 1 });
    expect(failure(remove, stuck)).toBe("the services did not follow: Keycloak is down");
    expect(failure(domain({ kind: "Show" }), refused)).toBeUndefined();
    expect(failure(hostnamesList, refused)).toBeUndefined();
  });

  test("domain commands map to the server api", () => {
    expect(sent(domain({ kind: "Show" }))).toEqual(["GET", "/api/v1/server/domain", undefined]);
    const check = domain({ kind: "Check", domain: "work.example.com", noMeetings: true });
    expect(sent(check)).toEqual([
      "POST",
      "/api/v1/server/domain/check",
      { domain: "work.example.com", meetings: false },
    ]);
    const body = (command: ServerCommand) => sent(command)[2] as Record<string, unknown>;
    const none = body(set(undefined));
    expect(none).toEqual({ domain: "work.example.com", skip_checks: true, meetings: null });
    expect(Object.hasOwn(none, "meetings")).toBe(true);
    expect(none.meetings).toBeNull();
    expect(body(set(false)).meetings).toBe(false);
    expect(body(set(true)).meetings).toBe(true);
    expect(sent(set(undefined))[0]).toBe("PUT");
    const remove = domain({ kind: "Remove", noWait: true, timeout: 1 });
    expect(sent(remove)).toEqual(["DELETE", "/api/v1/server/domain", undefined]);
  });

  test("domain changes wait unless told not to", () => {
    expect(waitFor(set(undefined))).toBe(5);
    expect(waitFor(domain({ kind: "Remove", noWait: true, timeout: 9 }))).toBeUndefined();
    expect(waitFor(domain({ kind: "Remove", noWait: false, timeout: 9 }))).toBe(9);
    expect(waitFor(domain({ kind: "Show" }))).toBeUndefined();
    expect(waitFor(hostnamesList)).toBeUndefined();
  });

  test("certificates are read from files", () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-server-cmd-"));
    try {
      const cert = join(dir, "cert.pem");
      const key = join(dir, "key.pem");
      writeFileSync(cert, "CERT");
      writeFileSync(key, "KEY");
      const missing: ServerCommand = {
        kind: "Certificate",
        command: { kind: "Set", cert, key: join(dir, "missing.pem") },
      };
      expect(() => toRequest(missing)).toThrow();
      const command: ServerCommand = { kind: "Certificate", command: { kind: "Set", cert, key } };
      expect(sent(command)).toEqual(["PUT", "/api/v1/server/certificate", { cert_pem: "CERT", key_pem: "KEY" }]);
      expect(sent({ kind: "Certificate", command: { kind: "Remove" } })[0]).toBe("DELETE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rotating the pinned certificate is one post that says who must pair again", () => {
    // `server certificate rotate-pinned` parses to this; the parsing half lives in the clap tests.
    const parsed: ServerCommand = { kind: "Certificate", command: { kind: "RotatePinned" } };
    expect(sent(parsed)).toEqual(["POST", "/api/v1/server/certificate/pinned/rotate", undefined]);
    expect(waitFor(parsed)).toBeUndefined();
    expect(failure(parsed, { status: "error" })).toBeUndefined();
    const notice = rotatedNotice("cd12");
    expect(notice.startsWith("the pinned certificate is new: cd12\n")).toBe(true);
    expect(notice.endsWith("must pair or log in again")).toBe(true);
  });

  test("google needs a secret", () => {
    expect(() => toRequest(googleCommand(undefined))).toThrow();
    expect(() => toRequest(googleCommand(" \n"))).toThrow();
    expect(sent(googleCommand("s\n"))).toEqual([
      "PUT",
      "/api/v1/server/sso/google",
      { client_id: "id", client_secret: "s" },
    ]);
    expect(sent({ kind: "Google", command: { kind: "Remove" } })).toEqual([
      "DELETE",
      "/api/v1/server/sso/google",
      undefined,
    ]);
  });

  test("hostname commands check the service id", () => {
    const put: ServerCommand = {
      kind: "Hostnames",
      command: { kind: "Set", service: "erp", prefix: "books", upstream: "10.0.0.5:8080" },
    };
    const [method, uri, body] = sent(put);
    expect([method, uri, body]).toEqual([
      "PUT",
      "/api/v1/server/hostnames/erp",
      { prefix: "books", upstream: "10.0.0.5:8080", port: null },
    ]);
    expect((body as Record<string, unknown>).port).toBeNull();
    for (const bad of ["", "Erp", "a/b", "../x"]) {
      const remove: ServerCommand = { kind: "Hostnames", command: { kind: "Remove", service: bad } };
      expect(() => toRequest(remove)).toThrow();
    }
    const remove: ServerCommand = { kind: "Hostnames", command: { kind: "Remove", service: "my-erp2" } };
    expect(sent(remove)[1]).toBe("/api/v1/server/hostnames/my-erp2");
    expect(sent(hostnamesList)).toEqual(["GET", "/api/v1/server/hostnames", undefined]);
  });

  test("the domain reads as lines", () => {
    const text = domainSummary(domainView());
    for (const line of [
      "domain       work.example.com (active)",
      "url          https://work.example.com",
      "certificate  R11 (acme), until 2027-03-16, for work.example.com",
      "google       off",
      "redirect URI https://work.example.com/kc/realms/omz/broker/google/endpoint",
      "services     done: services use https://work.example.com",
      "meetings     on",
      "  erp          https://erp.work.example.com -> 10.0.0.5:8080 (port 7446), certificate active",
    ]) {
      expect(text).toContain(line);
    }
    expect(text).not.toContain("uploaded");
    const bare = domainView();
    bare.domain = null;
    (bare.apply as Record<string, unknown>).status = "idle";
    (bare.google as Record<string, unknown>).enabled = true;
    bare.error = { code: "certificate_failed", message: "no" };
    bare.custom_certificate = structuredClone(bare.certificate);
    bare.hostnames = [];
    const plain = domainSummary(bare);
    expect(plain).toContain("domain       none: answering by address");
    expect(plain).toContain("google       on");
    expect(plain).toContain("error        no");
    expect(plain).toContain("uploaded     R11");
    expect(plain).not.toContain("services     ");
    expect(plain).not.toContain("service hosts");
  });

  test("the check reads as lines with advice", () => {
    const check = {
      domain: "work.example.com",
      ready: false,
      resolves_to: [],
      expected_ips: ["203.0.113.7", "10.0.0.4"],
      port_443: "unknown",
      advice: ["Add an A record.", "Open 443."],
    };
    expect(checkSummary(check)).toBe(
      "work.example.com is not ready\nresolves to  \nthis server  203.0.113.7, 10.0.0.4\n" +
        "port 443     unknown\n- Add an A record.\n- Open 443.",
    );
    expect(checkSummary({ domain: "a.example.com", ready: true }).startsWith("a.example.com is ready")).toBe(true);
  });

  test("changes settle when services and certificate are done", () => {
    expect(settled(domainView())).toBe(true);
    const moving = domainView();
    (moving.apply as Record<string, unknown>).status = "running";
    expect(settled(moving)).toBe(false);
    const issuing = domainView();
    issuing.status = "issuing";
    expect(settled(issuing)).toBe(false);
  });
});
