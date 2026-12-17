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

const crate = (path: string) => readFileSync(new URL(`../../../crates/${path}`, import.meta.url), "utf8");

const checkDomain = (value: string) => domainRule.check?.(value, {}) ?? null;

const codes = (source: string, map: Record<string, string>) => Object.keys(map).filter((code) => !source.includes(`"${code}"`));

describe("Settings rules follow the server", () => {
  it("uses the limits of the identity handlers", () => {
    expect(crate("omz-identity/src/http.rs")).toContain(`const MAX_NAME: usize = ${MAX_KEY_NAME};`);
    expect(crate("omz-identity/src/credentials.rs")).toContain(`const MAX_LABEL: usize = ${MAX_PASSKEY_LABEL};`);
  });

  it("reads a domain as valid_domain does", () => {
    const rust = crate("omz-setup/src/api.rs");
    expect(rust).toContain("(1..=63).contains(&label.len())");
    expect(rust).toContain("domain.len() <= 253");
    expect(rust).toContain("labels.len() >= 2");
    expect(checkDomain("Work.Example.com.")).toBeNull();
    expect(checkDomain("203.0.113.7")).not.toBeNull();
    expect(checkDomain("localhost")).not.toBeNull();
  });

  it("reads a service address as hostnames.rs does", () => {
    const rust = crate("omz-setup/src/hostnames.rs");
    expect(rust).toContain("(1..=63).contains(&text.len())");
    expect(rust).toContain(`const RESERVED_PREFIXES: [&str; 2] = [${RESERVED_HOST_PREFIXES.map((prefix) => `"${prefix}"`).join(", ")}];`);
    expect(rust).toContain("Some(port) if port < 1024");
    expect(codes(rust, hostnameServerCodes)).toEqual([]);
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

  it("reads quiet hours as quiet.rs does", () => {
    expect(crate("omz-notify/src/quiet.rs")).toContain("hour.len() != 2 || minute.len() != 2");
    expect([isClock("22:00"), isClock("7:00"), isClock("24:00")]).toEqual([true, false, false]);
    expect([isTimeZone("Europe/Berlin"), isTimeZone("Mars/Base")]).toEqual([true, false]);
  });

  it("maps only error codes the handlers send", () => {
    const identity = ["http.rs", "credentials.rs", "security.rs", "kc.rs"].map((file) => crate(`omz-identity/src/${file}`)).join("\n");
    expect(codes(identity, { ...keyServerCodes, ...passkeyServerCodes, ...passwordServerCodes })).toEqual([]);
    const setup = ["api.rs", "server_api.rs", "tls.rs"].map((file) => crate(`omz-setup/src/${file}`)).join("\n");
    expect(codes(setup, { ...domainServerCodes, ...certificateServerCodes, ...googleServerCodes })).toEqual([]);
    const services = ["http.rs", "install.rs", "manifest.rs"].map((file) => crate(`omz-services/src/${file}`)).join("\n");
    expect(codes(services, Object.fromEntries(installManifestCodes.map((code) => [code, code])))).toEqual([]);
    const notify = ["handlers.rs", "apns.rs", "quiet.rs"].map((file) => crate(`omz-notify/src/${file}`)).join("\n");
    expect(codes(notify, apnsServerCodes)).toEqual([]);
  });

  it("maps the field names the handlers put in error.fields", () => {
    const identity = ["http.rs", "credentials.rs", "security.rs", "kc.rs"].map((file) => crate(`omz-identity/src/${file}`)).join("\n");
    expect(codes(identity, { new: passwordServerFields.new })).toEqual([]);
    const setup = ["api.rs", "server_api.rs", "tls.rs"].map((file) => crate(`omz-setup/src/${file}`)).join("\n");
    expect(codes(setup, { ...certificateServerFields, ...googleServerFields })).toEqual([]);
    const notify = ["handlers.rs", "apns.rs", "quiet.rs"].map((file) => crate(`omz-notify/src/${file}`)).join("\n");
    expect(codes(notify, { ...quietServerFields, ...apnsServerFields, team_id: "", key_id: "" })).toEqual([]);
  });
});
