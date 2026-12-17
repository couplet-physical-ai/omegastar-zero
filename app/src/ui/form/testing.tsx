// Helpers for form tests (happy-dom): render, type like a browser, submit, and answer API calls.
// Only tests import these helpers, so they may patch globals that a real page must not touch.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { useTransport } from "../../api/client";
import { webTransport } from "../../api/transport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function showModal(this: HTMLDialogElement) {
  this.setAttribute("open", "");
}
function closeDialog(this: HTMLDialogElement) {
  this.removeAttribute("open");
}

let mounted: { root: Root; host: HTMLElement } | null = null;

/** Renders `node` into a fresh element on the page; `dialog` elements open and close as in a browser. */
export async function render(node: ReactNode): Promise<HTMLElement> {
  if (typeof HTMLDialogElement !== "undefined") {
    HTMLDialogElement.prototype.showModal ??= showModal;
    HTMLDialogElement.prototype.close ??= closeDialog;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = { root, host };
  await act(async () => root.render(node));
  return host;
}

/** Unmounts what `render` mounted, as a reload or navigating away does. */
export async function unmount(): Promise<void> {
  const current = mounted;
  mounted = null;
  if (!current) return;
  await act(async () => current.root.unmount());
  current.host.remove();
}

/** Lets pending promises and timers of `ms` run. */
export const settle = (ms = 0) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

/** Types into a React-controlled field the way a browser does: set the value, then fire `input`. */
export async function type(field: Element | null, value: string): Promise<void> {
  if (!field) throw new Error("no field to type into");
  const element = field as HTMLInputElement | HTMLTextAreaElement;
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Picks `value` in a `select`. */
export async function choose(select: Element | null, value: string): Promise<void> {
  if (!select) throw new Error("no select to choose in");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

export async function click(element: Element | null): Promise<void> {
  if (!element) throw new Error("nothing to click");
  await act(async () => (element as HTMLElement).click());
}

/** Submits `form`, the form around an element, or the form a footer button names with `form=`, and lets the request settle. */
export async function submit(form: Element | null): Promise<void> {
  const owner = form?.getAttribute("form");
  const target = form instanceof HTMLFormElement ? form : owner ? document.getElementById(owner) : form?.closest("form");
  if (!(target instanceof HTMLFormElement)) throw new Error("no form to submit");
  await act(async () => target.requestSubmit());
  await settle();
}

/** The button whose text is `text`. */
export const button = (scope: ParentNode, text: string): HTMLButtonElement | null =>
  [...scope.querySelectorAll("button")].find((element) => element.textContent?.trim() === text) ?? null;

/** The field's error under it, found through `aria-describedby`; null when it shows none. */
export function fieldError(field: Element | null): string | null {
  const ids = (field?.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean);
  for (const id of ids) {
    const element = document.getElementById(id);
    if (element?.classList.contains("ui-field__error")) return element.textContent;
  }
  return null;
}

/** Every draft in sessionStorage, as one string, to check what was kept and what was not. */
export const storedDrafts = (): string =>
  Object.entries(sessionStorage)
    .filter(([key]) => key.startsWith("omz.draft."))
    .map(([, value]) => value)
    .join("\n");

export interface Call {
  method: string;
  path: string;
  body: unknown;
}

export type Reply = { status: number; body?: unknown };

/** Answers API calls from `handle` (method, path without the query, parsed JSON body); records every call. */
export function fakeApi(handle: (call: Call) => Reply | undefined): Call[] {
  const calls: Call[] = [];
  const decoder = new TextDecoder();
  useTransport({
    ...webTransport,
    request: (method, path, _headers, body) => {
      const text = body ? decoder.decode(body) : "";
      let parsed: unknown = text;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        parsed = text;
      }
      const call = { method, path: path.split("?")[0] ?? path, body: parsed };
      calls.push(call);
      const reply = handle(call) ?? { status: 404, body: { error: { code: "not_found", message: `${method} ${call.path} is not faked`, hint: "" } } };
      return Promise.resolve({ status: reply.status, contentType: "application/json", body: new TextEncoder().encode(reply.body === undefined ? "" : JSON.stringify(reply.body)) });
    },
  });
  return calls;
}

/** The error body the server sends for a validation failure. */
export const invalid = (code: string, message: string, fields?: Record<string, string>): Reply => ({
  status: 400,
  body: { error: { code, message, hint: "Fix the fields named in error.fields and send the request again.", ...(fields ? { fields } : {}) } },
});

const CONTROLS = "input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]), select, textarea";
const marked = (element: Element | null | undefined): boolean => Boolean(element?.querySelector(".ui-field__mark"));

/**
 * The controls of the forms under `root`, open dialogs included, whose visible label does not say Required or Optional.
 * The label is a field's own label, the legend of the fieldset around a radio or checkbox list,
 * or the element named by `aria-labelledby`.
 * A box with no visible label at all, such as a composer with only a placeholder, is not listed.
 * Check that it has `aria-required` instead.
 */
export function unmarkedFields(root: ParentNode = document.body): string[] {
  const found: string[] = [];
  for (const form of root.querySelectorAll("form")) {
    for (const control of form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(CONTROLS)) {
      if (control.closest(".ui-field__mark, [hidden], [aria-hidden=true]")) continue;
      const labels = [...(control.labels ?? [])];
      const named = (control.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean).map((id) => document.getElementById(id));
      const legend = control.closest("fieldset")?.querySelector(":scope > legend");
      if (labels.some(marked) || named.some(marked) || marked(legend)) continue;
      if (labels.length === 0 && named.length === 0 && !legend) continue;
      found.push(control.name || control.id || control.outerHTML.slice(0, 80));
    }
  }
  return found;
}
