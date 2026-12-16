import { api } from "./client";
import { inTauri } from "./tauri";

/** `url` as an absolute address: a path the server answered is resolved against the server, not the app. */
export function absoluteUrl(url: string): string {
  try {
    return new URL(url, new URL(api.url("/"), window.location.href)).href;
  } catch {
    return url;
  }
}

/** Opens `url` in the system browser. The Tauri web view ignores `window.open`, so the desktop and phone
 *  apps go through the opener plugin; the web build opens a new tab. */
export async function openExternal(url: string): Promise<void> {
  const target = absoluteUrl(url);
  if (!/^https?:\/\//i.test(target)) throw new Error("The server sent an address the app will not open.");
  if (inTauri()) {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(target);
    return;
  }
  window.open(target, "_blank", "noopener,noreferrer");
}
