// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { asDomainState } from "../api/server";
import { button, fakeApi, fieldError, invalid, render, storedDrafts, submit, type, unmarkedFields, unmount } from "../ui/form/testing";
import { DomainDialog } from "./DomainDialogs";
import { CertificateDialog, GoogleDialog } from "./ServerDialogs";

const field = (name: string) => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`);
const nothing = () => undefined;

const CERT = "-----BEGIN CERTIFICATE-----\nMIIBcertbody\n-----END CERTIFICATE-----";
const KEY = "-----BEGIN PRIVATE KEY-----\nMIIEkeyb0dy\n-----END PRIVATE KEY-----";

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Add a domain", () => {
  it("checks DNS, then keeps the domain and shows the server's reason on it when the save fails", async () => {
    const calls = fakeApi(({ method, path }) => {
      if (method === "POST" && path === "/api/v1/server/domain/check") {
        return { status: 200, body: { domain: "work.example.com", expected_ips: ["203.0.113.7"], resolves_to: ["203.0.113.7"], matches: true, port_443: "open", ready: true, advice: [], names: [] } };
      }
      if (method === "PUT" && path === "/api/v1/server/domain") return invalid("invalid_domain", "work.example.com is not a domain name", { domain: "work.example.com is not a domain name" });
      return undefined;
    });
    await render(<DomainDialog state={asDomainState({})} onClose={nothing} onSaved={nothing} />);
    expect(unmarkedFields(document.body)).toEqual([]);
    await type(field("domain"), "Work.Example.com");
    await submit(field("domain"));
    expect(document.body.textContent).toContain("Ready. The server can get a certificate");
    expect(storedDrafts()).toContain("Work.Example.com");

    await submit(field("domain"));
    expect(calls.map((call) => [call.method, call.body])).toEqual([
      ["POST", { domain: "work.example.com" }],
      ["PUT", { domain: "work.example.com" }],
    ]);
    expect(fieldError(field("domain"))).toBe("work.example.com is not a domain name.");
    expect(field("domain")?.value).toBe("Work.Example.com");
    expect(storedDrafts()).toContain("Work.Example.com");
    expect(button(document.body, "Use this domain")).not.toBeNull();
  });

  it("refuses an IP address before it asks the server", async () => {
    const calls = fakeApi(nothing);
    await render(<DomainDialog state={asDomainState({})} onClose={nothing} onSaved={nothing} />);
    await type(field("domain"), "203.0.113.7");
    await submit(field("domain"));
    expect(fieldError(field("domain"))).toBe("Enter a name such as work.example.com, without https://.");
    expect(calls).toEqual([]);
  });
});

describe("Use your own certificate", () => {
  it("keeps the chain, never stores the private key, and shows the server's reason on the field it names", async () => {
    let answer = invalid("invalid_certificate", "the key does not match the certificate", { key_pem: "the key does not match the certificate" });
    const calls = fakeApi(({ method, path }) => (method === "PUT" && path === "/api/v1/server/certificate" ? answer : undefined));
    await render(<CertificateDialog onClose={nothing} onSaved={nothing} />);
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(document.activeElement).toBe(field("cert"));
    expect(document.querySelector('button[aria-label="Load file for the private key"]')).not.toBeNull();
    await type(field("cert"), CERT);
    await type(field("privateKey"), KEY);
    await submit(field("cert"));
    expect(calls).toHaveLength(1);
    expect(fieldError(field("privateKey"))).toBe("The key does not match the certificate.");
    expect(fieldError(field("cert"))).toBeNull();
    expect(field("cert")?.value).toBe(CERT);
    expect(field("privateKey")?.value).toBe(KEY);
    expect(storedDrafts()).toContain("MIIBcertbody");
    expect(storedDrafts()).not.toContain("MIIEkeyb0dy");

    answer = invalid("certificate_expired", "the certificate expired", { cert_pem: "the certificate expired" });
    await submit(field("cert"));
    expect(fieldError(field("cert"))).toBe("The certificate expired.");
  });

  it("checks both PEM blocks before it sends anything", async () => {
    const calls = fakeApi(nothing);
    await render(<CertificateDialog onClose={nothing} onSaved={nothing} />);
    await type(field("cert"), "hello");
    await submit(field("cert"));
    expect(fieldError(field("cert"))).toBe("This does not look like a PEM certificate (-----BEGIN CERTIFICATE-----).");
    expect(fieldError(field("privateKey"))).toBe("Private key is required.");
    expect(calls).toEqual([]);
  });
});

describe("Turn on Google sign-in", () => {
  it("keeps the client ID, never stores the secret, and shows the server's reason on the field it names", async () => {
    fakeApi(({ method, path }) =>
      method === "PUT" && path === "/api/v1/server/sso/google" ? invalid("invalid_google_client", "a client secret is required", { client_secret: "a client secret is required" }) : undefined,
    );
    await render(<GoogleDialog redirect="https://work.example.com/cb" replacing={false} onClose={nothing} onSaved={nothing} />);
    expect(unmarkedFields(document.body)).toEqual([]);
    await type(field("clientId"), "123.apps.googleusercontent.com");
    await type(field("clientSecret"), "GOCSPX-shh");
    await submit(field("clientId"));
    expect(fieldError(field("clientSecret"))).toBe("A client secret is required.");
    expect(fieldError(field("clientId"))).toBeNull();
    expect(field("clientSecret")?.value).toBe("GOCSPX-shh");
    expect(storedDrafts()).toContain("123.apps.googleusercontent.com");
    expect(storedDrafts()).not.toContain("GOCSPX");
  });
});
