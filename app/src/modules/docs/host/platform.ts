// Where this build runs.
// In a browser, it is the web app the server hosts, or `bun run dev`.
// In the Tauri app, on desktop or phone, the Rust side holds the pinned connection to the server.

import { inTauri } from "../../../api/tauri";

/** Running inside the Tauri app (desktop or phone): requests, the page socket and the event stream go through Rust. */
export const isDesktop: boolean = typeof window !== "undefined" && inTauri();

/** The phone or tablet OS when this is the Tauri mobile app, else null. */
export const mobileOS: "ios" | "android" | null = (() => {
  if (!isDesktop || typeof navigator === "undefined") return null;
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return "android";
  // iPadOS reports a Mac user agent; a Tauri webview with touch points on "Mac" is the iOS app.
  if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && (navigator.maxTouchPoints ?? 0) > 1)) return "ios";
  return null;
})();

/** The iOS or Android app. */
export const isMobileApp = mobileOS !== null;
