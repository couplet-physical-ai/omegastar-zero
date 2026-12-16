// Shell services the Docs views call: clipboard, toasts, the trail, outside links and moving between views.

import type { PageRef, Session } from "./omega";
import { docsPathOf } from "./deepLink";

/** Copies `text`; false when the browser refused. */
export async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** The origin links are written with. */
export const shareServer = (): string => (typeof location === "undefined" ? "" : location.origin);

export interface Toast {
  title: string;
  body?: string;
}
const toastListeners = new Set<(t: Toast) => void>();

/** Shows a short note through the app toast (the module root listens); with nobody listening, a quiet status
 * line at the bottom that never takes focus and fades on its own. */
export function showLinkToast(title: string, body?: string) {
  if (toastListeners.size) return toastListeners.forEach((f) => f({ title, body }));
  if (typeof document === "undefined") return;
  if (current) {
    clearTimeout(current.timer);
    current.el.remove();
  }
  const el = document.createElement("div");
  el.className = "link-toast";
  el.setAttribute("role", "status");
  el.setAttribute("aria-live", "polite");
  const b = document.createElement("b");
  b.textContent = title;
  el.append(b);
  if (body) {
    const span = document.createElement("span");
    span.textContent = body;
    el.append(span);
  }
  document.body.append(el);
  const timer = window.setTimeout(() => {
    el.remove();
    if (current?.el === el) current = null;
  }, 2400);
  current = { el, timer };
}
let current: { el: HTMLElement; timer: number } | null = null;

export function onToast(f: (t: Toast) => void): () => void {
  toastListeners.add(f);
  return () => void toastListeners.delete(f);
}

export interface DocsCrumb {
  label: string;
  /** Where the crumb goes; none for the view in front. */
  to?: PageRef;
  /** An emoji, or "lock" for a restricted page. */
  icon?: string | null;
}
let trail: DocsCrumb[] | null = null;
const trailListeners = new Set<() => void>();

export function setDocsTrail(_tab: string, crumbs: DocsCrumb[] | null) {
  trail = crumbs;
  trailListeners.forEach((f) => f());
}
export const docsTrail = () => trail;
export function watchTrail(f: () => void): () => void {
  trailListeners.add(f);
  return () => void trailListeners.delete(f);
}

export function openOutside(url: string) {
  window.open(url, "_blank", "noopener,noreferrer");
}

export const isNarrowNow = (): boolean => typeof matchMedia === "function" && matchMedia("(max-width: 760px)").matches;

/** Moves the app to `path` the way the router does. */
export function go(path: string, replace = false) {
  if (replace) history.replaceState(null, "", path);
  else history.pushState(null, "", path);
  dispatchEvent(new PopStateEvent("popstate"));
}

/** Opens a Docs view through the shell's `tab_open` (the module root moves the route). */
export function openNav(_s: Session, call: (op: "tab_open", a: { page: PageRef; space: string }) => Promise<unknown>, kind: string, space: string, params: Record<string, string>): Promise<unknown> {
  const page: PageRef = Object.keys(params).length ? { kind, params } : { kind };
  return call("tab_open", { page, space });
}

type Call = (op: "tab_open", a: { page: PageRef; space: string }) => Promise<unknown>;
const readPersonal = () => import("../shell/personal").then((m) => m.personalSpaceKey(3000));

/** Entering Docs: your personal space once Docs knows it, else Docs home. */
export async function openDocs(session: Session, call: Call, personal: () => Promise<string | null> = readPersonal): Promise<unknown> {
  const key = await personal().catch(() => null);
  const page: PageRef = key ? { kind: "docs.space", params: { ds: key } } : { kind: "docs.home" };
  return call("tab_open", { page, space: session.activeSpace });
}
export const frontTab = (s: Session) => s.tab;
export const openUpdateSettings = () => location.reload();

/** The app theme follows the OS or the theme switch; Docs has none of its own. */
export const setAppearance = (_a: unknown) => undefined;
