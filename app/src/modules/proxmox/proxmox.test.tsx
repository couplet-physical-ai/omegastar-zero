// @vitest-environment happy-dom
import axe from "axe-core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useTransport } from "../../api/client";
import { type Transport, webTransport } from "../../api/transport";
import type { ServerModule } from "../../shell/nav";
import { RouterProvider } from "../../shell/router";
import { SessionProvider } from "../../shell/session";
import { ToastProvider } from "../../ui";
import { liveParser } from "./api";
import { ticksFor } from "./charts";
import { resetPveClient } from "./data";
import { createFakePve, type FakeMode, type FakePve } from "./fake";
import ProxmoxPage, { fleetFacts } from "./index";
import { daysToFull } from "./Storage";
import { fitColumns } from "./table";
import type { LiveEvent } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const answer = (status: number, data: unknown) => ({ status, contentType: "application/json", body: encode(data) });
const MODULES: ServerModule[] = [{ id: "proxmox", name: "Proxmox", enabled: true }];
/** What `/api/modules` answers and whether every Proxmox read is refused; each test starts with both as normal. */
let listed: ServerModule[] = MODULES;
let refused = false;
const ADMIN = { id: "p-1", email: "alice@example.com", name: "Alice Test", roles: ["admin"], permissions: [], photo_url: null };

let fake: FakePve;
let push: ((event: LiveEvent) => void) | null = null;
let root: Root | null = null;

function transport(): Transport {
  return {
    ...webTransport,
    request: async (method, path, _headers, body) => {
      const url = new URL(path, "http://app.test");
      if (url.pathname === "/api/modules") return answer(200, { items: listed });
      if (refused && url.pathname.startsWith("/api/v1/proxmox")) return answer(403, { error: { code: "forbidden", message: "no" } });
      if (url.pathname.startsWith("/api/v1/proxmox")) {
        const parsed = body?.length ? JSON.parse(new TextDecoder().decode(body)) : undefined;
        const result = fake.handle(method, url.pathname, url.searchParams, parsed);
        if (result.status === 204) return { status: 204, contentType: "", body: new Uint8Array() };
        return answer(result.status, result.body);
      }
      return answer(404, { error: { code: "not_found", message: "Not found" } });
    },
    stream: (path, _headers, onText) => {
      if (!path.endsWith("/proxmox/events")) return () => undefined;
      const frame = (event: LiveEvent) => onText(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
      push = frame;
      setTimeout(() => frame(fake.snapshot()));
      return () => {
        push = null;
      };
    },
  };
}

async function render(path: string, mode: FakeMode = "on"): Promise<HTMLElement> {
  fake = createFakePve({ now: Math.floor(Date.now() / 1000), mode });
  useTransport(transport());
  window.history.replaceState(null, "", path);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <RouterProvider>
        <ToastProvider>
          <SessionProvider me={ADMIN} onSignOut={async () => undefined}>
            <ProxmoxPage />
          </SessionProvider>
        </ToastProvider>
      </RouterProvider>,
    ),
  );
  return host;
}

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function until<T>(find: () => T | null | undefined | false, what: string, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${document.body.innerHTML.slice(0, 2000)}`);
    await wait(25);
  }
}

const meter = (label: string) => document.querySelector<HTMLElement>(`[role="meter"][aria-label="${label}"]`);

async function violations(scope: Element) {
  const result = await axe.run(scope, { rules: { "color-contrast": { enabled: false }, region: { enabled: false } } });
  return result.violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(", ")}`);
}

function showModal(this: HTMLDialogElement) {
  this.setAttribute("open", "");
}

function closeDialog(this: HTMLDialogElement) {
  this.removeAttribute("open");
}

beforeEach(() => {
  resetPveClient();
  listed = MODULES;
  refused = false;
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = showModal;
    HTMLDialogElement.prototype.close = closeDialog;
  }
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  useTransport(webTransport);
});

describe("when Proxmox cannot open", () => {
  it("tells a person without Proxmox access who to ask, under the Proxmox header", async () => {
    refused = true;
    const host = await render("/proxmox");
    await until(() => host.querySelector(".ui-state h2")?.textContent === "You have no access to Proxmox yet", "the no-access page");
    expect(host.querySelector(".ui-page-header__title")?.textContent).toBe("Proxmox");
    expect(host.textContent).toContain("Ask an admin to give you Proxmox access in Access.");
    expect(await violations(host)).toEqual([]);
  });

  it("gives an admin Turn Proxmox on when the module is off", async () => {
    listed = [{ id: "proxmox", name: "Proxmox", enabled: false }];
    const host = await render("/proxmox");
    await until(() => host.querySelector(".ui-state h2")?.textContent === "Proxmox is turned off", "the off page");
    expect([...host.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Turn Proxmox on"]);
  });
});

describe("overview", () => {
  it("lists every node with meters, shows the alerts and follows the live stream", async () => {
    const host = await render("/proxmox");
    await until(() => meter("CPU of pve-prod-04"), "node rows");
    expect(document.querySelectorAll(".pve-alert")).toHaveLength(6);
    expect(document.querySelector(".pve-alert .ui-status")?.textContent).toBe("Critical");
    expect(host.querySelector(".pve-sub")?.textContent).toContain("11 nodes in 2 clusters and 2 standalone hosts");

    const hot = (fake.snapshot() as Extract<LiveEvent, { type: "snapshot" }>).data.nodes.find((entry) => entry.name === "pve-prod-04");
    if (!hot || !push) throw new Error("no stream");
    const send = push;
    await act(async () => send({ type: "node", data: { ...hot, cpu: 0.12 } }));
    await until(() => meter("CPU of pve-prod-04")?.getAttribute("aria-valuenow") === "12", "the live CPU");
    await act(async () => send({ type: "alert_cleared", data: { id: "node_offline:node:lab/lab-03" } }));
    await until(() => document.querySelectorAll(".pve-alert").length === 5, "the cleared alert");
    expect(await violations(host)).toEqual([]);
  });
});

describe("guests", () => {
  it("renders only the rows in view out of 1,000+ and filters by search", async () => {
    const host = await render("/proxmox/guests");
    await until(() => host.querySelector(".pve-result"), "the guests");
    expect(host.querySelector(".pve-result")?.textContent).toMatch(/1,227 of 1,227 guests/);
    const rendered = host.querySelectorAll("tbody.pve-row").length;
    expect(rendered).toBeGreaterThan(5);
    expect(rendered).toBeLessThan(120);
    const search = host.querySelector<HTMLInputElement>('input[type="search"]');
    if (!search) throw new Error("no search");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "win-ad");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await until(() => !/1,227 of/.test(host.querySelector(".pve-result")?.textContent ?? ""), "the filtered count");
    for (const name of host.querySelectorAll(".pve-name__text")) expect(name.textContent).toMatch(/^win-ad-/);
  });
});

describe("adding the first host", () => {
  it("shows the enroll command, waits, then says which node was added", async () => {
    const host = await render("/proxmox", "empty");
    const create = await until(() => [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Create enroll command")), "the button");
    await act(async () => create.click());
    const command = await until(() => host.querySelector(".pve-command__text"), "the command");
    expect(command.textContent).toMatch(/^s=\$\(curl -fsSLk? .*enroll\.sh\) && bash -c "\$s" enroll\.sh \S+$/);
    expect(host.textContent).toContain("Waiting for the host to run it");
    fake.enroll();
    await until(() => host.textContent?.includes("Added pve-a1"), "the added host", 5000);
    expect(await violations(host)).toEqual([]);
  });
});

describe("helpers", () => {
  it("parses named stream events and skips unnamed ones", () => {
    const seen: string[] = [];
    const feed = liveParser((event) => seen.push(`${event.type}:${JSON.stringify(event.data)}`));
    feed('event: alert_cleared\ndata: {"id":"a1"}\n\ndata: {"x":1}\n\nevent: no');
    feed('de\ndata: {"id":"n"}\n\n');
    expect(seen).toEqual(['alert_cleared:{"id":"a1"}', 'node:{"id":"n"}']);
  });

  it("drops low-priority columns as the table narrows", () => {
    const columns = [{ id: "a" }, { id: "b", width: 300, pri: 1 }, { id: "c", width: 300, pri: 2 }];
    expect(fitColumns(columns, 1200).map((c) => c.id)).toEqual(["a", "b", "c"]);
    expect(fitColumns(columns, 700).map((c) => c.id)).toEqual(["a", "b"]);
    expect(fitColumns(columns, 500).map((c) => c.id)).toEqual(["a"]);
  });

  it("puts byte ticks on powers of 1024 and projects when storage fills", () => {
    expect(ticksFor(3.4 * 1024 ** 3, true)).toEqual([0, 1, 2, 3, 4].map((n) => n * 1024 ** 3));
    expect(ticksFor(73)).toEqual([0, 20, 40, 60, 80]);
    const day = 86400;
    const history = { target: "storage:s", timeframe: "month" as const, step_s: day, series: { time: [0, day, 2 * day, 3 * day], used: [10, 20, 30, 40], total: [100, 100, 100, 100] } };
    expect(daysToFull(history)).toBeCloseTo(6, 5);
    expect(daysToFull({ ...history, series: { ...history.series, used: [40, 40, 40, 40] } })).toBeNull();
  });

  it("names the fleet by clusters and standalone hosts", () => {
    const base = { nodes: [], totals: { cpu_used: 0, cpu_total: 0, mem_used: 0, mem_total: 0, disk_used: 0, disk_total: 0, guests_running: 0, guests_total: 0 }, alerts: [], updated_at: "" };
    const solo = { ...base, clusters: [{ id: "x", name: "x", quorate: true, nodes_total: 1, nodes_online: 1 }] };
    expect(fleetFacts({ ...solo, nodes: [{} as never] })).toBe("1 standalone host");
  });
});
