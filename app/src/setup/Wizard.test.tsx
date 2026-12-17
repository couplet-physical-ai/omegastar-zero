// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useTransport } from "../api/client";
import { webTransport } from "../api/transport";
import { button, click, fakeApi, fieldError, render, storedDrafts, submit, type, unmarkedFields, unmount } from "../ui/form/testing";
import { Wizard } from "./Wizard";

const field = (host: HTMLElement, name: string) => host.querySelector(`[name="${name}"]`) as HTMLInputElement;

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  useTransport(webTransport);
  document.body.innerHTML = "";
});

describe("pairing in the browser", () => {
  it("marks the pairing code Required, checks it on the page and never stores it", async () => {
    const calls = fakeApi(() => undefined);
    const host = await render(<Wizard host={{ kind: "web" }} onFinished={() => undefined} />);
    expect(unmarkedFields(host)).toEqual([]);
    expect(field(host, "code").getAttribute("aria-required")).toBe("true");
    await submit(field(host, "code"));
    expect(fieldError(field(host, "code"))).toBe("Pairing code is required.");
    expect(calls).toHaveLength(0);
    await type(field(host, "code"), "not a code");
    expect(storedDrafts()).not.toContain("not a code");
  });
});

describe("connecting the desktop app to a running server", () => {
  it("marks the address Required and the fingerprint Optional", async () => {
    fakeApi(() => undefined);
    const host = await render(<Wizard host={{ kind: "desktop", profile: null }} onFinished={() => undefined} />);
    await click(button(host, "Connect to a running server"));
    expect(unmarkedFields(host)).toEqual([]);
    expect(field(host, "address").getAttribute("aria-required")).toBe("true");
    expect(field(host, "fingerprint").getAttribute("aria-required")).toBeNull();
    expect(host.querySelector(`label[for="${field(host, "fingerprint").id}"]`)?.textContent).toBe("Certificate fingerprintOptional");
    await submit(field(host, "address"));
    expect(fieldError(field(host, "address"))).toBe("Server address is required.");
  });
});
