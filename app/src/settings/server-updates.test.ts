import { describe, expect, it } from "vitest";

import { adminNotice, desktopNotice, phoneAppNotice } from "../shell/UpdateNotices";
import { intervalChange, intervalOptions, latestLine, runLine, sentence, type UpdateRun, type UpdateStatus, validWindow } from "./server-updates";

const settings = { check: true, check_every_hours: 6, auto_install: false, window: "03:00" };

function status(change: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    current: "0.2.4",
    latest: { version: "0.2.5", published_at: "2026-12-20T08:00:00Z", notes: "Fixes", notes_url: "https://example.com/notes" },
    available: true,
    installable: true,
    blocked: null,
    checked_at: "2026-12-20T09:00:00Z",
    check_error: null,
    next_check: null,
    source: "GitHub Releases",
    self_update: { supported: true, reason: null },
    run: null,
    settings,
    ...change,
  };
}

function run(change: Partial<UpdateRun>): UpdateRun {
  return { id: "1", phase: "downloading", from: "0.2.4", to: "0.2.5", progress: null, detail: "", started_at: "", finished_at: null, outcome: null, ...change };
}

describe("server updates", () => {
  it("offers check intervals from every hour to once a day, or off", () => {
    expect(intervalOptions(settings).map((o) => o.value)).toEqual(["off", "1", "2", "3", "4", "6", "8", "12", "24"]);
    expect(intervalOptions({ ...settings, check_every_hours: 5 }).map((o) => o.value)).toContain("5");
    expect(intervalOptions(settings)[1]?.label).toBe("Every hour");
    expect(intervalChange("off")).toEqual({ check: false });
    expect(intervalChange("12")).toEqual({ check: true, check_every_hours: 12 });
  });

  it("says what an update does in each phase and how it ended", () => {
    expect(runLine(run({ progress: 45 }))).toBe("Downloading 0.2.5… 45%");
    expect(runLine(run({}))).toBe("Downloading 0.2.5…");
    expect(runLine(run({ phase: "verifying" }))).toBe("Checking the download against SHA256SUMS…");
    expect(runLine(run({ phase: "health_check" }))).toBe("Waiting for 0.2.5 to start…");
    expect(runLine(run({ phase: "rolling_back" }))).toBe("0.2.5 did not start; going back to 0.2.4…");
    expect(runLine(run({ phase: "finished", outcome: "done" }))).toBe("Updated to 0.2.5.");
    expect(runLine(run({ phase: "finished", outcome: "rolled_back", detail: "it did not answer as 0.2.5 within 120 s" }))).toBe(
      "The update to 0.2.5 was rolled back; 0.2.4 runs again. It did not answer as 0.2.5 within 120 s.",
    );
    expect(runLine(run({ phase: "finished", outcome: "failed", detail: "checksum mismatch." }))).toBe("The update to 0.2.5 failed. Checksum mismatch.");
    expect(sentence("  ")).toBe("");
  });

  it("names the latest release's state", () => {
    expect(latestLine(status())).toEqual({ label: "Update available", tone: "warn" });
    expect(latestLine(status({ installable: false, blocked: "1.0.0 is a new major version" })).label).toBe("Needs the installer");
    expect(latestLine(status({ available: false })).label).toBe("Up to date");
    expect(latestLine(status({ latest: null })).label).toBe("Not checked yet");
    expect(latestLine(status({ latest: null, check_error: "offline" })).label).toBe("Could not check");
  });

  it("takes the maintenance window as a 24-hour time", () => {
    expect(validWindow("03:00")).toBe("03:00");
    expect(validWindow(" 23:59 ")).toBe("23:59");
    for (const bad of ["3:00", "24:00", "12:60", "noon", ""]) expect(validWindow(bad)).toBeNull();
  });

  it("tells admins about a new release until they dismiss that version, and follows a running update", () => {
    expect(adminNotice(null, null)).toBeNull();
    expect(adminNotice(status(), null)?.text).toBe("Omegastar Zero 0.2.5 is available; this server runs 0.2.4. Update it from Settings, Server.");
    expect(adminNotice(status(), "0.2.5")).toBeNull();
    expect(adminNotice(status(), "0.2.4")).not.toBeNull();
    expect(adminNotice(status({ installable: false, blocked: "Needs the installer: 1.0.0 is a new major version" }), null)?.text).toContain("1.0.0 is a new major version");
    expect(adminNotice(status({ available: false }), null)).toBeNull();
    expect(adminNotice(status({ run: run({ progress: 10 }) }), "0.2.5")).toEqual({ text: "Downloading 0.2.5… 10%", follow: true });
    expect(adminNotice(status({ available: false, run: run({ phase: "finished", outcome: "done" }) }), null)).toBeNull();
  });

  it("tells the desktop app about a newer app, and first about a server newer than the app", () => {
    expect(desktopNotice("0.2.4", "0.2.5", null)).toBe("The server runs Omegastar Zero 0.2.5; this app is 0.2.4. Update the app to match.");
    expect(desktopNotice("0.2.4", "0.2.5", "0.2.5")).toContain("Update the app to match");
    expect(desktopNotice("0.2.5", "0.2.5", "0.2.6")).toBe("Omegastar Zero 0.2.6 is available for this app.");
    expect(desktopNotice("0.2.5", "0.2.4", null)).toBeNull();
    expect(desktopNotice(null, "0.2.5", null)).toBeNull();
  });
});

describe("the iPhone app's update line", () => {
  it("tells a person to update the app when the server is newer", () => {
    expect(phoneAppNotice("0.3.0", "0.4.0")).toBe(
      "The server runs Omegastar Zero 0.4.0; this app is 0.3.0. Install the newer app from TestFlight, or ask your admin for it.",
    );
  });

  it("says nothing when the app matches or is newer, or a version is unknown", () => {
    expect(phoneAppNotice("0.3.0", "0.3.0")).toBeNull();
    expect(phoneAppNotice("0.4.0", "0.3.0")).toBeNull();
    expect(phoneAppNotice(null, "0.3.0")).toBeNull();
    expect(phoneAppNotice("0.3.0", null)).toBeNull();
  });
});
