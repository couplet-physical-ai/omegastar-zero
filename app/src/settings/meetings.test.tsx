// @vitest-environment happy-dom
import axe from "axe-core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { useTransport } from "../api/client";
import type { DomainState } from "../api/server";
import { webTransport } from "../api/transport";
import { ToastProvider } from "../ui";
import { meetingsSwitch } from "./domain";
import { Server } from "./Server";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MEET = { id: "meet", label: "Meetings", enabled: true };
const idle = { status: "idle", detail: "" } as const;

const answer = (status: number, body: unknown) => ({ status, contentType: "application/json", body: encoder.encode(JSON.stringify(body)) });

const state = (domain: string | null, enabled: boolean, apply: DomainState["apply"] = idle) => ({ domain, services: [{ ...MEET, enabled }], apply });

describe("the Meetings switch", () => {
  it("is off and disabled with a hint without a domain", () => {
    expect(meetingsSwitch(state(null, false))).toEqual({
      label: "Meetings",
      on: false,
      disabled: true,
      detail: "Meetings needs a domain. It turns on when you add one.",
    });
  });

  it("follows the server with a domain and waits while a change is applied", () => {
    expect(meetingsSwitch(state("work.example.com", true))).toEqual({
      label: "Meetings",
      on: true,
      disabled: false,
      detail: "Video meetings at meet.work.example.com.",
    });
    expect(meetingsSwitch(state("work.example.com", false))?.detail).toBe("Off. Turn it on for video meetings at meet.work.example.com.");
    expect(meetingsSwitch(state("work.example.com", true, { status: "running", detail: "" }))?.disabled).toBe(true);
    expect(meetingsSwitch(state("work.example.com", true, { status: "failed", detail: "" }))?.disabled).toBe(false);
  });

  it("is absent on a server without Meetings", () => {
    expect(meetingsSwitch({ domain: "work.example.com", services: [{ id: "other", label: "Other", enabled: true }], apply: idle })).toBeNull();
  });
});

let root: Root | null = null;
let sent: { method: string; url: string; body: unknown }[] = [];

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function mount(domain: string | null, enabled: boolean): Promise<HTMLElement> {
  let services = [{ ...MEET, enabled }];
  sent = [];
  useTransport({
    ...webTransport,
    request: async (method, url, _headers, body) => {
      const parsed: unknown = body ? JSON.parse(decoder.decode(body)) : undefined;
      sent.push({ method, url, body: parsed });
      if (url.startsWith("/api/v1/server/domain")) {
        if (method === "PUT" && parsed && typeof parsed === "object" && "meetings" in parsed) {
          services = [{ ...MEET, enabled: parsed.meetings === true }];
        }
        return answer(method === "PUT" ? 202 : 200, { domain, status: domain ? "active" : "none", services, apply: idle });
      }
      if (url.startsWith("/healthz")) return answer(200, { version: "0.2.0", mode: "bundled" });
      if (url.startsWith("/api/auth/providers")) return answer(200, { password: true, passkey: domain !== null });
      return answer(404, { error: { code: "not_found", message: "Not here" } });
    },
  });
  const host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <ToastProvider>
        <Server />
      </ToastProvider>,
    ),
  );
  await wait(50);
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  useTransport(webTransport);
});

const meetings = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Meetings"]');

async function accessible(host: HTMLElement) {
  const result = await axe.run(host, { rules: { "color-contrast": { enabled: false }, region: { enabled: false } } });
  return result.violations.flatMap((violation) => violation.nodes.map((node) => `${violation.id}: ${node.target.join(" ")}`));
}

describe("Meetings in server settings", () => {
  it("turns Meetings off for the domain through server.domain.set", async () => {
    const host = await mount("work.example.com", true);
    const toggle = meetings(host);
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(toggle?.disabled).toBe(false);
    expect(await accessible(host)).toEqual([]);
    await act(async () => toggle?.click());
    await wait(50);
    expect(sent.filter((request) => request.method === "PUT")).toEqual([
      { method: "PUT", url: "/api/v1/server/domain", body: { domain: "work.example.com", meetings: false, skip_checks: true } },
    ]);
    expect(meetings(host)?.getAttribute("aria-checked")).toBe("false");
    await act(async () => meetings(host)?.click());
    await wait(50);
    expect(sent.filter((request) => request.method === "PUT").at(-1)?.body).toEqual({ domain: "work.example.com", meetings: true });
    expect(meetings(host)?.getAttribute("aria-checked")).toBe("true");
  });

  it("shows Meetings off and disabled with a hint without a domain", async () => {
    const host = await mount(null, false);
    const toggle = meetings(host);
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    expect(toggle?.disabled).toBe(true);
    expect(host.textContent).toContain("Meetings needs a domain. It turns on when you add one.");
    expect(await accessible(host)).toEqual([]);
  });
});
