import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

// A call asks for the camera and the microphone in three places.
// The call's frame lets the meeting page ask.
// iOS and macOS show the app's usage text when they ask the person.
// The Mac app's hardened runtime needs an entitlement for each device.
// Without the text, iOS ends the app; without the entitlement, macOS refuses quietly.
// These files are config, so this reads them. Vitest runs in `app/`.
const read = (path: string) => readFileSync(path, "utf8");

/** The string a plist gives `key`, or null. */
function plistString(plist: string, key: string): string | null {
  const match = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plist);
  return match?.[1] ?? null;
}

const USAGE = ["NSCameraUsageDescription", "NSMicrophoneUsageDescription"];

describe("the apps may use the camera and the microphone in a call", () => {
  it("the call's frame may ask for both", () => {
    const allow = /<iframe[^>]*\ballow="([^"]*)"/s.exec(read("src/modules/meet/frame.tsx"))?.[1] ?? "";
    expect(allow.split(";").map((part) => part.trim())).toEqual(expect.arrayContaining(["camera", "microphone"]));
  });

  it("the iPhone app says why it asks, in its Info.plist and in the project it is made from", () => {
    const plist = read("src-tauri/gen/apple/omz-app_iOS/Info.plist");
    const project = read("src-tauri/gen/apple/project.yml");
    for (const key of USAGE) {
      expect(plistString(plist, key), key).toBeTruthy();
      expect(project, key).toMatch(new RegExp(`^\\s+${key}: \\S`, "m"));
    }
  });

  it("the Info.plist Tauri merges into the Mac and iPhone bundles says why it asks", () => {
    const plist = read("src-tauri/Info.plist");
    for (const key of USAGE) expect(plistString(plist, key), key).toBeTruthy();
  });

  it("the Mac app's entitlements allow both devices", () => {
    const config = JSON.parse(read("src-tauri/tauri.conf.json")) as { bundle: { macOS: { entitlements?: string } } };
    const file = config.bundle.macOS.entitlements;
    expect(file).toBeTruthy();
    const entitlements = read(`src-tauri/${file}`);
    for (const key of ["com.apple.security.device.audio-input", "com.apple.security.device.camera"]) {
      expect(entitlements, key).toMatch(new RegExp(`<key>${key.replaceAll(".", "\\.")}</key>\\s*<true/>`));
    }
  });
});
