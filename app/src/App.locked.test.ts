// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";

import { webTransport } from "./api/transport";
import { useTransport } from "./api/client";
import { boot, readHealth } from "./App";
import { fakeApi } from "./ui/form/testing";

afterEach(() => useTransport(webTransport));

describe("a server with the Google-only lock on", () => {
  it("counts a bare 401 on /healthz as a server that wants sign-in, and opens the sign-in screen with Google only", async () => {
    fakeApi((call) => {
      if (call.path === "/healthz" || call.path === "/api/me") return { status: 401, body: undefined };
      if (call.path === "/api/auth/providers") return { status: 200, body: { password: false, google: true, passkey: false } };
      return undefined;
    });
    expect(await readHealth()).toMatchObject({ mode: "ready", locked: true });
    expect(await boot()).toMatchObject({ kind: "login", providers: { password: false, google: true, passkey: false } });
  });

  it("still fails on other errors", async () => {
    fakeApi((call) => (call.path === "/healthz" ? { status: 500, body: { error: { code: "internal", message: "broken", hint: "" } } } : undefined));
    await expect(readHealth()).rejects.toThrow("broken");
  });
});
