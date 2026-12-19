import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { FINGERPRINT_HEX, fingerprintProblem, hostServerFields, hostUrlProblem, POLL_MAX_S, POLL_MIN_S, settingsServerFields, SUSTAIN_MAX_S } from "./rules";

const source = (file: string) => readFileSync(new URL(`../../../../server/src/modules/proxmox/${file}`, import.meta.url), "utf8");
const grouped = (n: number) => String(n).replace(/\B(?=(\d{3})+$)/g, "_");

describe("Proxmox rules follow the server", () => {
  it("uses the limits of admin.ts and pve.ts", () => {
    const admin = source("admin.ts");
    const pve = source("pve.ts");
    expect(admin).toContain(`!(settings.poll_s >= ${POLL_MIN_S} && settings.poll_s <= ${POLL_MAX_S})`);
    expect(admin).toContain(`limits.sustain_s > ${grouped(SUSTAIN_MAX_S)}`);
    expect(admin).toContain("!(value > 0 && value <= 1)");
    expect(pve).toContain(`/^[0-9a-f]{${FINGERPRINT_HEX}}$/.test(plain)`);
    expect(pve).toContain('url.protocol !== "https:"');
    expect(pve).toContain("`user@realm!name`");
  });

  it("maps every field admin.ts names in error.fields", () => {
    const admin = source("admin.ts");
    for (const name of [...Object.keys(settingsServerFields), ...Object.keys(hostServerFields)]) expect(admin).toContain(`"${name}"`);
    for (const name of ["url", "fingerprint", "address"]) expect(admin).toMatch(new RegExp(`onField(Async)?\\("${name}"`));
  });

  it("takes the addresses and fingerprints the server takes", () => {
    for (const good of ["pve1.lan", "pve1.lan:8006", "https://10.0.0.5:8006", "https://[fd00::5]:8006"]) expect(hostUrlProblem(good)).toBeNull();
    for (const wrong of ["http://pve1.lan", "ftp://pve1.lan", "https://", "https://pve1.lan:99999"]) expect(hostUrlProblem(wrong)).not.toBeNull();
    expect(fingerprintProblem(Array.from({ length: 32 }, () => "AB").join(":"))).toBeNull();
    expect(fingerprintProblem("ab".repeat(32))).toBeNull();
    expect(fingerprintProblem("AB:CD")).not.toBeNull();
    expect(fingerprintProblem("zz".repeat(32))).not.toBeNull();
  });
});
