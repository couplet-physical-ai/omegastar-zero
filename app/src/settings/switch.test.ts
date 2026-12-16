import { describe, expect, it, vi } from "vitest";

import type { Profile } from "../host";
import { healthDomain, isAddressUrl, switchProfile, switchTarget } from "./switch";

const profile: Profile = { url: "https://203.0.113.7:7443", fingerprint: "ab".repeat(32), api_key: null, setup_token: null, session: "omz_s_1" };

describe("switching a profile from the pinned IP to the domain", () => {
  it("tells addresses from names", () => {
    expect(isAddressUrl("https://203.0.113.7:7443")).toBe(true);
    expect(isAddressUrl("https://[2001:db8::7]:7443")).toBe(true);
    expect(isAddressUrl("https://work.example.com")).toBe(false);
    expect(isAddressUrl("not a url")).toBe(false);
  });

  it("offers the switch only for an IP profile and an active domain", () => {
    expect(switchTarget(profile.url, "work.example.com", true)).toBe("https://work.example.com");
    expect(switchTarget(profile.url, "work.example.com", false)).toBeNull();
    expect(switchTarget("https://work.example.com", "work.example.com", true)).toBeNull();
    expect(switchTarget(profile.url, null, true)).toBeNull();
    expect(switchTarget(null, "work.example.com", true)).toBeNull();
  });

  it("checks the domain against the public CA, then saves it without a pin and keeps the session", async () => {
    const probe = vi.fn(async () => ({ ok: true, version: "0.2.0", mode: "ready" as const }));
    const save = vi.fn(async () => undefined);
    const next = await switchProfile(profile, "https://work.example.com", { probe, save });
    expect(probe).toHaveBeenCalledWith("https://work.example.com", "");
    expect(save).toHaveBeenCalledWith({ ...profile, url: "https://work.example.com", fingerprint: null });
    expect(next.session).toBe("omz_s_1");
  });

  it("leaves the saved profile alone when the domain does not answer", async () => {
    const probe = vi.fn(async () => {
      throw new Error("certificate not trusted");
    });
    const save = vi.fn(async () => undefined);
    await expect(switchProfile(profile, "https://work.example.com", { probe, save })).rejects.toThrow("certificate not trusted");
    expect(save).not.toHaveBeenCalled();
  });

  it("reads a domain from /healthz when the server reports one", () => {
    expect(healthDomain({ ok: true, domain: "work.example.com" })).toBe("work.example.com");
    expect(healthDomain({ ok: true })).toBeNull();
    expect(healthDomain(null)).toBeNull();
  });
});
