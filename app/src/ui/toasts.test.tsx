// @vitest-environment happy-dom
import { act, useEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ToastProvider, useToast } from "./feedback";
import { render, unmount } from "./form/testing";

afterEach(() => {
  unmount();
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
  Reflect.deleteProperty(HTMLElement.prototype, "hidePopover");
});

const caught: { fire: ReturnType<typeof useToast> } = { fire: () => undefined };

function Catch() {
  const toast = useToast();
  useEffect(() => {
    caught.fire = toast;
  }, [toast]);
  return null;
}

describe("toasts over an open dialog", () => {
  it("join the top layer as a popover, entering it again with each new toast", async () => {
    const open = new Set<Element>();
    const shown: Element[] = [];
    // happy-dom has no popover API: stand-ins record what the browser would do.
    Object.defineProperty(HTMLElement.prototype, "showPopover", {
      configurable: true,
      value(this: HTMLElement) {
        open.add(this);
        shown.push(this);
      },
    });
    Object.defineProperty(HTMLElement.prototype, "hidePopover", {
      configurable: true,
      value(this: HTMLElement) {
        open.delete(this);
      },
    });
    vi.spyOn(HTMLElement.prototype, "matches").mockImplementation(function (this: HTMLElement, selector: string) {
      return selector === ":popover-open" ? open.has(this) : false;
    });
    const host = await render(
      <ToastProvider>
        <Catch />
      </ToastProvider>,
    );
    const layer = host.querySelector(".ui-toasts");
    expect(layer?.getAttribute("popover")).toBe("manual");
    expect(shown).toHaveLength(0);
    await act(async () => caught.fire({ message: "Uploaded" }));
    await act(async () => caught.fire({ message: "Could not save", tone: "error" }));
    // Each toast shows the layer again, so it lands above a dialog opened after the first one.
    expect(shown).toEqual([layer, layer]);
    expect(open.has(layer as Element)).toBe(true);
    expect(layer?.textContent).toContain("Could not save");
  });
});

describe("toasts while a modal dialog is open", () => {
  it("live inside the top open dialog, so their buttons can be pressed and a press is no press on the backdrop", async () => {
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.appendChild(dialog);
    try {
      await render(
        <ToastProvider>
          <Catch />
        </ToastProvider>,
      );
      await act(async () => caught.fire({ message: "Could not save", tone: "error" }));
      const stack = document.querySelector(".ui-toasts");
      expect(stack?.parentElement).toBe(dialog);
      // Dismiss works from inside the dialog.
      const dismiss = stack?.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
      await act(async () => dismiss?.click());
      expect(document.querySelector(".ui-toast")).toBeNull();
    } finally {
      dialog.remove();
    }
  });
});

describe("a toast as its dialog goes away", () => {
  it("never calls the popover on a stack that left the page, so the app keeps rendering", async () => {
    // Stand-ins that throw like the browser does on an element that is not in the page.
    Object.defineProperty(HTMLElement.prototype, "showPopover", {
      configurable: true,
      value(this: HTMLElement) {
        if (!this.isConnected) throw new DOMException("Element is not connected", "InvalidStateError");
      },
    });
    Object.defineProperty(HTMLElement.prototype, "hidePopover", {
      configurable: true,
      value(this: HTMLElement) {
        if (!this.isConnected) throw new DOMException("Element is not connected", "InvalidStateError");
      },
    });
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.appendChild(dialog);
    await render(
      <ToastProvider>
        <Catch />
        <p className="still-here">page</p>
      </ToastProvider>,
    );
    await act(async () => caught.fire({ message: "Saved" }));
    expect(document.querySelector(".ui-toasts")?.parentElement).toBe(dialog);
    // The dialog leaves the page (its component unmounted) and the next toast comes at once.
    await act(async () => {
      dialog.remove();
      caught.fire({ message: "Sent" });
    });
    await act(async () => caught.fire({ message: "Done" }));
    expect(document.querySelector(".still-here")).not.toBeNull();
    expect(document.querySelector(".ui-toasts")?.isConnected).toBe(true);
    expect(document.querySelector(".ui-toasts")?.textContent).toContain("Done");
  });
});

/** A drawer that closes itself and says so in a toast in the same moment, as a delete from a deal drawer does. */
function DrawerThatDeletes() {
  const [open, setOpen] = useState(true);
  const toast = useToast();
  return open ? (
    <dialog open>
      <button
        type="button"
        className="delete"
        onClick={() => {
          setOpen(false);
          toast({ message: "Deleted" });
        }}
      >
        Delete
      </button>
    </dialog>
  ) : null;
}

describe("a toast fired as its dialog unmounts", () => {
  it("keeps the app on screen", async () => {
    Object.defineProperty(HTMLElement.prototype, "showPopover", {
      configurable: true,
      value(this: HTMLElement) {
        if (!this.isConnected) throw new DOMException("Element is not connected", "InvalidStateError");
      },
    });
    Object.defineProperty(HTMLElement.prototype, "hidePopover", {
      configurable: true,
      value(this: HTMLElement) {
        if (!this.isConnected) throw new DOMException("Element is not connected", "InvalidStateError");
      },
    });
    await render(
      <ToastProvider>
        <Catch />
        <p className="still-here">page</p>
        <DrawerThatDeletes />
      </ToastProvider>,
    );
    // A first toast while the drawer is open puts the stack inside it.
    await act(async () => caught.fire({ message: "Loaded" }));
    await act(async () => document.querySelector<HTMLButtonElement>("button.delete")?.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(document.querySelector(".still-here")).not.toBeNull();
    expect(document.querySelector(".ui-toasts")?.textContent).toContain("Deleted");
  });
});
