// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { asDomainState } from "../api/server";
import { button, fakeApi, fieldError, invalid, render, storedDrafts, submit, type, unmarkedFields, unmount } from "../ui/form/testing";
import { DomainDialog } from "./DomainDialogs";
import { CertificateDialog, GoogleDialog, HostnameDialog, RemoveHostnameDialog } from "./ServerDialogs";

const field = (name: string) => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`);
const nothing = () => undefined;

const CERT = "-----BEGIN CERTIFICATE-----\nMIIBcertbody\n-----END CERTIFICATE-----";
const KEY = "-----BEGIN PRIVATE KEY-----\nMIIEkeyb0dy\n-----END PRIVATE KEY-----";

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Service addresses", () => {
  const ERP = { service: "erp", prefix: "erp", upstream: "10.0.0.5:8080", url: "https://erp.work.example.com", port: 7446, status: "active" };

  it("adds a service address, checking the fields first and showing a taken name on its field", async () => {
    let attempt = 0;
    const calls = fakeApi(({ method, path }) => {
      if (method !== "PUT" || path !== "/api/v1/server/hostnames/erp") return undefined;
      attempt += 1;
      return attempt === 1 ? { status: 409, body: { error: { code: "hostname_taken", message: "prefix erp is taken by books", hint: "" } } } : { status: 200, body: ERP };
    });
    let saved = 0;
    await render(<HostnameDialog host={null} domain="work.example.com" onClose={nothing} onSaved={() => (saved += 1)} />);
    expect(unmarkedFields(document.body)).toEqual([]);
    await type(field("service"), "erp");
    await type(field("prefix"), "www");
    await type(field("upstream"), "http://10.0.0.5");
    await type(field("port"), "80");
    await submit(field("service"));
    expect(fieldError(field("prefix"))).toBe("www is kept for the server itself. Pick another name.");
    expect(fieldError(field("upstream"))).toBe("Enter host:port, such as 10.0.0.5:8080.");
    expect(fieldError(field("port"))).toBe("A port from 1024 to 65535, or leave it empty.");
    expect(calls).toHaveLength(0);

    await type(field("prefix"), "ERP");
    await type(field("upstream"), "10.0.0.5:8080");
    await type(field("port"), "");
    await submit(field("service"));
    expect(fieldError(field("prefix"))).toBe("Prefix erp is taken by books.");
    await submit(field("service"));
    expect(calls.map((call) => call.body)).toEqual([
      { prefix: "erp", upstream: "10.0.0.5:8080" },
      { prefix: "erp", upstream: "10.0.0.5:8080" },
    ]);
    expect(saved).toBe(1);
  });

  it("changes an address with its upstream and port filled in, without asking for the service again", async () => {
    const calls = fakeApi(({ method, path }) => (method === "PUT" && path === "/api/v1/server/hostnames/erp" ? { status: 200, body: ERP } : undefined));
    await render(<HostnameDialog host={ERP} domain={null} onClose={nothing} onSaved={nothing} />);
    expect(field("service")).toBeNull();
    expect([field("prefix")?.value, field("upstream")?.value, field("port")?.value]).toEqual(["erp", "10.0.0.5:8080", "7446"]);
    await type(field("upstream"), "10.0.0.6:8080");
    await submit(field("upstream"));
    expect(calls.map((call) => call.body)).toEqual([{ prefix: "erp", upstream: "10.0.0.6:8080", port: 7446 }]);
  });

  it("asks before removing an address", async () => {
    const calls = fakeApi(({ method, path }) => (method === "DELETE" && path === "/api/v1/server/hostnames/erp" ? { status: 204 } : undefined));
    let removed = 0;
    await render(<RemoveHostnameDialog host={ERP} onClose={nothing} onRemoved={() => (removed += 1)} />);
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    await submit(button(dialog, "Remove"));
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["DELETE /api/v1/server/hostnames/erp"]);
    expect(removed).toBe(1);
  });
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
