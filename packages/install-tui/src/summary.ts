import { stalledOn } from "./model";
import { installUrl, type Pairing, serverUrl } from "./pairing";
import type { SetupState } from "./types";

/** What stays in the terminal after the screen closes: plain lines, the code on one line so it copies whole. */
export function summary(state: SetupState | null, code: string | null, pairing: Pairing | null): string {
  const lines: string[] = [];
  if (state?.done) {
    lines.push("Omegastar Zero is ready. Sign in with the Omegastar Zero app.");
    if (pairing) lines.push(`In a browser: ${serverUrl(pairing.hosts[0] ?? "127.0.0.1", pairing.port)}`);
    return `${lines.join("\n")}\n`;
  }
  const failed = state ? stalledOn(state) : null;
  if (failed) {
    lines.push(`Setup stopped: ${failed.label} failed.`);
    if (failed.detail) lines.push(failed.detail);
    lines.push("Run `omzero install` again to retry. Logs: journalctl -u omegastar-zero");
    return `${lines.join("\n")}\n`;
  }
  lines.push("Setup keeps running in the background (omegastar-zero.service).");
  if (code) {
    lines.push("", "Paste this pairing code into the Omegastar Zero app:", "", code, "");
    if (pairing) lines.push(`Or follow along in a browser: ${installUrl(pairing)}`);
  }
  lines.push("See the progress again: sudo omzero install --watch");
  return `${lines.join("\n")}\n`;
}
