// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import { webTransport } from "./api/transport";
import { useTransport } from "./api/client";
import { boot } from "./App";
import { desktop, type Profile } from "./host";
import { fakeApi } from "./ui/form/testing";

afterEach(() => {
  useTransport(webTransport);
  vi.restoreAllMocks();
});

const stored: Profile = { url: "https://198.51.100.7:7443", fingerprint: "ab", api_key: null, setup_token: null, session: "omz_s_old" };

describe("the desktop or iPhone app whose session the server ended", () => {
  it("forgets the stored session before it shows sign-in, so the next sign-in is not refused", async () => {
    vi.spyOn(desktop, "isDesktop").mockReturnValue(true);
    vi.spyOn(desktop, "loadProfile").mockResolvedValue(stored);
    const save = vi.spyOn(desktop, "saveProfile").mockResolvedValue(undefined);
    fakeApi((call) => {
      if (call.path === "/healthz") return { status: 200, body: { ok: true, version: "0.3.0", mode: "ready" } };
      if (call.path === "/api/me") return { status: 401, body: { error: { code: "unauthorized", message: "Sign-in required.", hint: "" } } };
      if (call.path === "/api/auth/providers") return { status: 200, body: { password: true, google: false, passkey: true } };
      return undefined;
    });
    const stage = await boot();
    expect(save).toHaveBeenCalledWith({ ...stored, session: null });
    expect(stage).toMatchObject({ kind: "login", profile: { url: stored.url, session: null } });
  });

  it("writes nothing when the profile holds no session", async () => {
    vi.spyOn(desktop, "isDesktop").mockReturnValue(true);
    vi.spyOn(desktop, "loadProfile").mockResolvedValue({ ...stored, session: null });
    const save = vi.spyOn(desktop, "saveProfile").mockResolvedValue(undefined);
    fakeApi((call) => {
      if (call.path === "/healthz") return { status: 200, body: { ok: true, version: "0.3.0", mode: "ready" } };
      if (call.path === "/api/me") return { status: 401, body: { error: { code: "unauthorized", message: "Sign-in required.", hint: "" } } };
      if (call.path === "/api/auth/providers") return { status: 200, body: { password: true, google: false, passkey: true } };
      return undefined;
    });
    expect(await boot()).toMatchObject({ kind: "login" });
    expect(save).not.toHaveBeenCalled();
  });
});
