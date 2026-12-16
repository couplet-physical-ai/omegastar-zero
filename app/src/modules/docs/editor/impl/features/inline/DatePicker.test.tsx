// @vitest-environment jsdom
import "../../../testing/setup";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { DatePicker } from "./DatePicker";

afterEach(cleanup);

const focused = () => (document.activeElement as HTMLElement | null)?.dataset.iso;
const key = (k: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(document.activeElement!, { key: k, ...init });

describe("date picker keyboard", () => {
  it("focuses the value, moves by day/week/month/year, and picks with Enter", () => {
    const onPick = vi.fn();
    const r = render(<DatePicker value="2026-11-13" onPick={onPick} />);
    expect(focused()).toBe("2026-11-13");
    key("ArrowRight");
    key("ArrowDown");
    expect(focused()).toBe("2026-11-21");
    key("PageDown");
    expect(focused()).toBe("2026-12-21");
    expect(r.getByRole("grid").getAttribute("aria-label")).toMatch(/2026/);
    key("PageUp", { shiftKey: true });
    expect(focused()).toBe("2025-12-21");
    key("Home");
    expect(new Date(2025, 11, Number(focused()!.slice(8))).getDay()).toBeLessThanOrEqual(1);
    const day = focused();
    expect(fireEvent.keyDown(document.activeElement!, { key: "Enter" })).toBe(false);
    expect(onPick).toHaveBeenCalledWith(day);
  });

  it("marks the value as selected and today as the current date", () => {
    render(<DatePicker value="2026-11-13" onPick={() => {}} />);
    const sel = document.querySelector('[aria-selected="true"] button') as HTMLElement;
    expect(sel.dataset.iso).toBe("2026-11-13");
    expect(document.querySelectorAll('[aria-current="date"]').length).toBeLessThanOrEqual(1);
  });

  it("picks today from the footer", () => {
    const onPick = vi.fn();
    const r = render(<DatePicker value="2020-01-01" onPick={onPick} />);
    fireEvent.click(r.getByText("Today"));
    const t = new Date();
    expect(onPick).toHaveBeenCalledWith(`${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`);
  });

  it("passive mode never takes focus and moves months through onCursor", () => {
    const onCursor = vi.fn();
    const before = document.activeElement;
    const r = render(<DatePicker value="2026-11-13" onPick={() => {}} onCursor={onCursor} />);
    expect(document.activeElement).toBe(before);
    fireEvent.click(r.getByLabelText("Next month"));
    expect(onCursor).toHaveBeenCalledWith("2026-12-13");
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    r.getByText("13").dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
  });
});
