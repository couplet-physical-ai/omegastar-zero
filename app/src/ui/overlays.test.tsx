// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { render, unmount } from "./form/testing";
import { Dialog, Sheet } from "./overlays";

afterEach(unmount);

/** A press as a finger or a mouse makes it: pointerdown on `from`, then the click the browser sends to `to`. */
async function press(from: Element, to: Element = from): Promise<void> {
  await act(async () => {
    from.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    to.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("closing a modal from its backdrop", () => {
  it("closes on a press that starts and ends on the backdrop", async () => {
    const onClose = vi.fn();
    const host = await render(
      <Dialog open title="Add" onClose={onClose}>
        <p>Body</p>
      </Dialog>,
    );
    await press(host.querySelector("dialog")!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("stays open when a tap on Save lands on the backdrop because the keyboard closed and the sheet moved", async () => {
    const onClose = vi.fn();
    const onSave = vi.fn();
    const host = await render(
      <Sheet
        open
        title="New expense"
        onClose={onClose}
        footer={
          <button type="button" onClick={onSave}>
            Save
          </button>
        }
      >
        <input aria-label="Merchant" />
      </Sheet>,
    );
    const dialog = host.querySelector("dialog")!;
    await press(host.querySelector("button:not([aria-label])")!, dialog);
    expect(onClose).not.toHaveBeenCalled();
    // a later press that does start on the backdrop still closes it
    await press(dialog);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ignores clicks inside the panel and a click with no press before it", async () => {
    const onClose = vi.fn();
    const host = await render(
      <Dialog open title="Add" onClose={onClose}>
        <p>Body</p>
      </Dialog>,
    );
    await press(host.querySelector("p")!);
    await act(async () => host.querySelector("dialog")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onClose).not.toHaveBeenCalled();
  });
});

async function sheetWithField() {
  const onSave = vi.fn();
  const host = await render(
    <Sheet
      open
      title="New expense"
      onClose={() => undefined}
      footer={
        <button type="button" onClick={onSave}>
          <span>Save</span>
        </button>
      }
    >
      <input aria-label="Merchant" />
      <input type="checkbox" aria-label="Billable" />
    </Sheet>,
  );
  return { host, onSave };
}

function mousedown(target: Element): MouseEvent {
  const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

describe("a footer button pressed while a field has focus", () => {
  it("keeps the field's focus, so a phone's keyboard does not close and move the sheet before the click", async () => {
    const { host, onSave } = await sheetWithField();
    host.querySelector<HTMLInputElement>('input[aria-label="Merchant"]')!.focus();
    const event = mousedown(host.querySelector("button span")!);
    expect(event.defaultPrevented).toBe(true);
    await act(async () => host.querySelector<HTMLButtonElement>(".ui-dialog__foot button")!.click());
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("leaves presses alone when no text field has focus", async () => {
    const { host } = await sheetWithField();
    host.querySelector<HTMLInputElement>('input[aria-label="Billable"]')!.focus();
    expect(mousedown(host.querySelector(".ui-dialog__foot button")!).defaultPrevented).toBe(false);
    (document.activeElement as HTMLElement | null)?.blur();
    expect(mousedown(host.querySelector(".ui-dialog__foot button")!).defaultPrevented).toBe(false);
    expect(mousedown(host.querySelector(".ui-dialog__foot")!).defaultPrevented).toBe(false);
  });
});
