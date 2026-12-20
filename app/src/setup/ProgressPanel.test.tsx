// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";

import { render, unmount } from "../ui/form/testing";
import { ProgressPanel } from "./ProgressPanel";

afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

const bar = (host: HTMLElement) => host.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow");

describe("the server progress panel", () => {
  it("waits with an empty bar while the server has sent nothing", async () => {
    const host = await render(<ProgressPanel state={null} finished={false} />);
    expect(bar(host)).toBe("0");
    expect(host.querySelector("p.muted")).not.toBeNull();
  });

  it("shows a full bar and no waiting line once the server is ready, even without steps", async () => {
    const host = await render(<ProgressPanel state={null} finished />);
    expect(bar(host)).toBe("100");
    expect(host.querySelector("p.muted")).toBeNull();
    expect(host.querySelector(".ui-status.ui-tone--ok")).not.toBeNull();
  });
});
