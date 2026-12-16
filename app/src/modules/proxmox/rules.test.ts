import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { FINGERPRINT_HEX, fingerprintProblem, hostUrlProblem, POLL_MAX_S, POLL_MIN_S, SUSTAIN_MAX_S } from "./rules";

const source = (file: string) => readFileSync(new URL(`../../../../crates/omz-proxmox/src/${file}`, import.meta.url), "utf8");
const grouped = (n: number) => String(n).replace(/\B(?=(\d{3})+$)/g, "_");

describe("Proxmox rules follow the server", () => {
  it("uses the limits of admin.rs and pve.rs", () => {
    const admin = source("admin.rs");
    const pve = source("pve.rs");
    expect(admin).toContain(`(${POLL_MIN_S}..=${POLL_MAX_S}).contains(&settings.poll_s)`);
    expect(admin).toContain(`settings.thresholds.sustain_s > ${grouped(SUSTAIN_MAX_S)}`);
    expect(admin).toContain("*share > 0.0 && *share <= 1.0");
    expect(pve).toContain(`plain.len() == ${FINGERPRINT_HEX}`);
    expect(pve).toContain('url.scheme() != "https"');
    expect(pve).toContain("`user@realm!name`");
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
