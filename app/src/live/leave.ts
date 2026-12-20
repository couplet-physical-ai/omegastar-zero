// Leaving the window. Closing or reloading a browser tab while edits are unconfirmed asks first (the desktop app's
// tabs close inside the app). Hidden or going: one last flush; pagehide also takes presence out, pageshow puts it back.

import { inTauri } from "../api/tauri";

/** The Tauri app (desktop or phone) closes its tabs inside the app: nothing to ask there. */
const isDesktop: boolean = typeof window !== "undefined" && inTauri();

type Check = () => boolean;
interface Leaver {
  hide(): void;
  show(): void;
  /** Hidden or going (visibilitychange to hidden, pagehide): send what is still unconfirmed. */
  flush?(): void;
}

const checks = new Set<Check>();
const leavers = new Set<Leaver>();
let installed = false;

function install() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  addEventListener("beforeunload", (e) => {
    if (isDesktop || ![...checks].some((c) => c())) return;
    e.preventDefault();
    e.returnValue = "";
  });
  addEventListener("pagehide", () => leavers.forEach((l) => (l.flush?.(), l.hide())));
  document.addEventListener("visibilitychange", () => void (document.visibilityState === "hidden" && leavers.forEach((l) => l.flush?.())));
  addEventListener("pageshow", (e) => void ((e as PageTransitionEvent).persisted && leavers.forEach((l) => l.show())));
}

/** While `check()` is true, closing the tab asks first. Returns the undo. */
export function warnOnLeave(check: Check): () => void {
  install();
  checks.add(check);
  return () => void checks.delete(check);
}

/** `hide` on pagehide, `show` when the page comes back from the back-forward cache. Returns the undo. */
export function onLeave(l: Leaver): () => void {
  install();
  leavers.add(l);
  return () => void leavers.delete(l);
}

/** Whether a tab close would ask now (tests and the QA pass). */
export const wouldWarn = () => [...checks].some((c) => c());
