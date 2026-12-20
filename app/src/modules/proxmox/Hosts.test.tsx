// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ToastProvider } from "../../ui";
import { button, click, fakeApi, fieldError, invalid, render, settle, storedDrafts, submit, type, unmarkedFields, unmount } from "../../ui/form/testing";
import { PveProvider, resetPveClient } from "./data";
import { EnrollPanel, ManualForm, ThresholdsForm } from "./Hosts";

const SECRET = "9f1c2d3e-secret-of-the-token";
const ADDED = { id: "h1", name: "pve1", url: "https://pve1.lan:8006/", cluster: null, nodes: ["pve1"], token_id: "omz@pve!omz", status: "pending", last_error: null, last_seen: null, added_at: "2026-12-16T10:00:00Z" };

function page(form = <ManualForm />) {
  return (
    <ToastProvider>
      <PveProvider live={false}>{form}</PveProvider>
    </ToastProvider>
  );
}

const field = (host: HTMLElement, name: string) => host.querySelector(`[name="${name}"]`) as HTMLInputElement;
/** The visible text of a control's label, its Required or Optional mark included. */
const labelText = (control: Element) => document.querySelector(`label[for="${CSS.escape(control.id)}"]`)?.textContent;

beforeEach(() => {
  sessionStorage.clear();
  resetPveClient();
});
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Add a host by hand", () => {
  it("keeps every field when the server refuses the token, shows why on the field, and never stores the secret", async () => {
    let attempt = 0;
    const calls = fakeApi(({ method, path }) => {
      if (method === "POST" && path === "/api/v1/proxmox/hosts") {
        attempt += 1;
        if (attempt === 1) return invalid("token_invalid", "Proxmox refused the API token", { token_id: "no such token on the host" });
        return { status: 201, body: ADDED };
      }
      return { status: 200, body: [] };
    });
    let host = await render(page());
    expect(unmarkedFields(host)).toEqual([]);
    expect([labelText(field(host, "url")), labelText(field(host, "tokenId")), labelText(field(host, "tokenSecret")), labelText(field(host, "fingerprint"))]).toEqual([
      "AddressRequired",
      "Token idRequired",
      "Token secretRequired",
      "Certificate fingerprintOptional",
    ]);
    await type(field(host, "url"), "https://pve1.lan:8006");
    await type(field(host, "tokenId"), "omz@pve!omz");
    await type(field(host, "tokenSecret"), SECRET);
    await submit(field(host, "url"));

    expect(fieldError(field(host, "tokenId"))).toBe("No such token on the host.");
    expect(field(host, "url").value).toBe("https://pve1.lan:8006");
    expect(field(host, "tokenId").value).toBe("omz@pve!omz");
    expect(field(host, "tokenSecret").value).toBe(SECRET);
    expect(storedDrafts()).toContain("omz@pve!omz");
    expect(storedDrafts()).not.toContain(SECRET);

    await unmount();
    host = await render(page());
    expect(field(host, "url").value).toBe("https://pve1.lan:8006");
    expect(field(host, "tokenId").value).toBe("omz@pve!omz");
    expect(field(host, "tokenSecret").value).toBe("");

    await type(field(host, "tokenSecret"), SECRET);
    await submit(button(host, "Add host"));
    const sent = calls.filter((call) => call.method === "POST").map((call) => call.body);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ url: "https://pve1.lan:8006", token_id: "omz@pve!omz", token_secret: SECRET });
    expect(field(host, "url").value).toBe("");
    expect(storedDrafts()).toBe("");
  });

  it("checks the address, token id and fingerprint on the page before it sends anything", async () => {
    const calls = fakeApi(() => ({ status: 200, body: [] }));
    const host = await render(page());
    await type(field(host, "url"), "http://pve1.lan");
    await type(field(host, "tokenId"), "omz");
    await type(field(host, "fingerprint"), "AB:CD");
    await submit(field(host, "url"));
    expect(fieldError(field(host, "url"))).toBe("Use https://, the way the host's web interface answers.");
    expect(fieldError(field(host, "tokenId"))).toBe("A token id reads user@realm!name, such as omz@pve!omz.");
    expect(fieldError(field(host, "tokenSecret"))).toBe("Token secret is required.");
    expect(fieldError(field(host, "fingerprint"))).toBe("A fingerprint is 32 bytes of hex, as pvenode cert info prints it.");
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });
});

describe("Alert settings", () => {
  it("checks the poll interval on the page, then sends the whole settings", async () => {
    const settings = { poll_s: 5, thresholds: { cpu: 0.9, mem: 0.9, storage: 0.85, sustain_s: 300 }, notify: true };
    const calls = fakeApi(({ method, path, body }) => {
      if (path !== "/api/v1/proxmox/settings") return undefined;
      return { status: 200, body: method === "PUT" ? body : settings };
    });
    const host = await render(page(<ThresholdsForm />));
    await settle(20);
    expect(field(host, "cpu").value).toBe("90");
    expect(unmarkedFields(host)).toEqual([]);
    expect(labelText(field(host, "poll"))).toBe("Check everyRequired");
    expect(field(host, "poll").required).toBe(true);
    expect(labelText(host.querySelector('[role="switch"]') as Element)).toBe("Notify adminsOptional");
    await type(field(host, "poll"), "1");
    await submit(field(host, "poll"));
    expect(fieldError(field(host, "poll"))).toBe("Check every must be at least 2.");
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
    await type(field(host, "poll"), "10");
    await type(field(host, "storage"), "80");
    await submit(field(host, "poll"));
    expect(calls.find((call) => call.method === "PUT")?.body).toEqual({ poll_s: 10, thresholds: { cpu: 0.9, mem: 0.9, storage: 0.8, sustain_s: 300 }, notify: true });
  });
});

describe("Enroll command", () => {
  it("shows an address the nodes cannot reach on the address field and keeps it", async () => {
    fakeApi(({ method, path, body }) => {
      if (method === "POST" && path === "/api/v1/proxmox/enroll-codes") {
        return body === undefined || JSON.stringify(body) === "{}"
          ? { status: 201, body: { code: "c1", command: 's=$(curl https://zero.example.com/api/v1/proxmox/enroll.sh) && bash -c "$s" enroll.sh c1', expires_at: "2099-01-01T00:00:00Z" } }
          : undefined;
      }
      return { status: 200, body: [] };
    });
    const host = await render(page(<EnrollPanel />));
    await click(button(host, "Create enroll command"));
    await settle(20);
    await click(button(host, "The hosts reach this server at another address?"));
    fakeApi(({ method, path }) => (method === "POST" && path === "/api/v1/proxmox/enroll-codes" ? invalid("invalid_address", "Use an address the Proxmox nodes reach", { address: "127.0.0.1 is not an address Proxmox nodes can reach" }) : { status: 200, body: [] }));
    expect(unmarkedFields(host)).toEqual([]);
    expect(labelText(field(host, "address"))).toBe("Hosts reach this server atRequired");
    await type(field(host, "address"), "127.0.0.1");
    await submit(field(host, "address"));
    expect(fieldError(field(host, "address"))).toBe("127.0.0.1 is not an address Proxmox nodes can reach.");
    expect(field(host, "address").value).toBe("127.0.0.1");
  });
});
