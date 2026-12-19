import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  apnsServerCodes,
  apnsServerFields,
  certificateServerCodes,
  certificateServerFields,
  domainRule,
  domainServerCodes,
  googleServerCodes,
  googleServerFields,
  installManifestCodes,
  hostnameServerCodes,
  isClock,
  isHostLabel,
  isUpstream,
  RESERVED_HOST_PREFIXES,
  isTimeZone,
  keyServerCodes,
  MAX_KEY_NAME,
  MAX_PASSKEY_LABEL,
  passkeyServerCodes,
  passwordServerCodes,
  passwordServerFields,
  quietServerFields,
} from "./rules";

const server = (path: string) => readFileSync(new URL(`../../../server/src/modules/${path}`, import.meta.url), "utf8");

const checkDomain = (value: string) => domainRule.check?.(value, {}) ?? null;

const codes = (source: string, map: Record<string, string>) => Object.keys(map).filter((code) => !source.includes(`"${code}"`));

describe("Settings rules follow the server", () => {
  it("uses the limits of the identity handlers", () => {
    expect(server("identity/http.ts")).toContain(`const MAX_NAME = ${MAX_KEY_NAME};`);
    expect(server("identity/credentials.ts")).toContain(`const MAX_LABEL = ${MAX_PASSKEY_LABEL};`);
  });

  it("reads a domain as validDomain does", () => {
    const api = server("setup/api.ts");
    expect(api).toContain("length >= 1 && length <= 63");
    expect(api).toContain("byteLength(domain) <= 253");
    expect(api).toContain("labels.length >= 2");
    expect(checkDomain("Work.Example.com.")).toBeNull();
    expect(checkDomain("203.0.113.7")).not.toBeNull();
    expect(checkDomain("localhost")).not.toBeNull();
  });

  it("reads a service address as hostnames.ts does", () => {
    const hostnames = server("setup/hostnames.ts");
    expect(hostnames).toContain("length >= 1 && length <= 63");
    expect(hostnames).toContain(`const RESERVED_PREFIXES = [${RESERVED_HOST_PREFIXES.map((prefix) => `"${prefix}"`).join(", ")}] as const;`);
    expect(hostnames).toContain("if (wanted < 1024)");
    expect(codes(hostnames, hostnameServerCodes)).toEqual([]);
    expect(["erp", "a-1", "-a", "a-", "Erp", "e_rp", ""].map(isHostLabel)).toEqual([true, true, false, false, false, false, false]);
    expect(["10.0.0.5:8080", "erp.omz.svc:80", "[::1]:8080", "10.0.0.5", "http://a:80", "a:80/x", "a:99999", ":80"].map(isUpstream)).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it("reads quiet hours as quiet.ts does", () => {
    expect(server("notify/quiet.ts")).toContain("utf8Length(hourText) !== 2 || utf8Length(minuteText) !== 2");
    expect([isClock("22:00"), isClock("7:00"), isClock("24:00")]).toEqual([true, false, false]);
    expect([isTimeZone("Europe/Berlin"), isTimeZone("Mars/Base")]).toEqual([true, false]);
  });

  it("maps only error codes the handlers send", () => {
    const identity = ["http.ts", "credentials.ts", "security.ts", "kc.ts"].map((file) => server(`identity/${file}`)).join("\n");
    expect(codes(identity, { ...keyServerCodes, ...passkeyServerCodes, ...passwordServerCodes })).toEqual([]);
    const setup = ["api.ts", "server_api.ts", "tls.ts"].map((file) => server(`setup/${file}`)).join("\n");
    expect(codes(setup, { ...domainServerCodes, ...certificateServerCodes, ...googleServerCodes })).toEqual([]);
    const services = ["http.ts", "install.ts", "manifest.ts"].map((file) => server(`services/${file}`)).join("\n");
    expect(codes(services, Object.fromEntries(installManifestCodes.map((code) => [code, code])))).toEqual([]);
    const notify = ["handlers.ts", "apns.ts", "quiet.ts"].map((file) => server(`notify/${file}`)).join("\n");
    expect(codes(notify, apnsServerCodes)).toEqual([]);
  });

  it("maps the field names the handlers put in error.fields", () => {
    const identity = ["http.ts", "credentials.ts", "security.ts", "kc.ts"].map((file) => server(`identity/${file}`)).join("\n");
    expect(codes(identity, { new: passwordServerFields.new })).toEqual([]);
    const setup = ["api.ts", "server_api.ts", "tls.ts"].map((file) => server(`setup/${file}`)).join("\n");
    expect(codes(setup, { ...certificateServerFields, ...googleServerFields })).toEqual([]);
    const notify = ["handlers.ts", "apns.ts", "quiet.ts"].map((file) => server(`notify/${file}`)).join("\n");
    expect(codes(notify, { ...quietServerFields, ...apnsServerFields, team_id: "", key_id: "" })).toEqual([]);
  });
});
