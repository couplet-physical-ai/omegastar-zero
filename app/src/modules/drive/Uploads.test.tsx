// @vitest-environment happy-dom
// The upload panel says what its uploads wait for.
// A name already taken waits for the person's choice, and the panel's head reports that choice, not uploads done.
// A long name gives way before its extension, which stays in sight.
// Each step waits on the queue or the DOM, never on a timer.
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useTransport } from "../../api/client";
import { DriveMock } from "./mock";
import { UploadQueue, type UploadTask } from "./upload";
import { summarize, UploadPanel } from "./Uploads";

// React schedules its own renders here: each step waits on the queue or on the DOM.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;

/** Resolves once `check` holds for the page, looked at on every change of the DOM. */
function whenDom(check: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    if (check()) return resolve();
    const observer = new MutationObserver(() => {
      if (!check()) return;
      observer.disconnect();
      resolve();
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
  });
}

/** Resolves once every upload in `queue` is in `state`. */
function whenAll(queue: UploadQueue, state: UploadTask["state"]): Promise<void> {
  return new Promise((resolve) => {
    const check = () => queue.snapshot().length > 0 && queue.snapshot().every((task) => task.state === state);
    if (check()) return resolve();
    const stop = queue.subscribe(() => {
      if (!check()) return;
      stop();
      resolve();
    });
  });
}

let root: Root | null = null;

beforeEach(() => {
  useTransport(new DriveMock({ now: () => Date.parse("2026-12-20T12:00:00Z") }).transport());
});

afterEach(() => {
  root?.unmount();
  root = null;
  document.body.innerHTML = "";
});

/** What the panel's head reports. */
const head = () => document.querySelector(".drive-uploads__title")?.getAttribute("data-summary") ?? null;

const task = (state: UploadTask["state"], n: number): UploadTask => ({
  key: `k${n}`,
  name: `file ${n}.txt`,
  size: 1,
  driveId: "personal",
  parentId: null,
  sent: 0,
  state,
  error: null,
  item: null,
  uploadId: null,
  replace: false,
});

describe("the upload panel", () => {
  it("says an upload waits for the person's choice when its name is taken, and keeps the name's extension in sight", async () => {
    const queue = new UploadQueue();
    // "Proposal draft.docx" is already in My drive.
    queue.add([new File(["v2"], "Proposal draft.docx")], "personal", null);
    await whenAll(queue, "conflict");
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    root.render(<UploadPanel queue={queue} />);
    await whenDom(() => head() !== null);
    expect(head()).toBe("choice");
    const row = document.querySelector(".drive-upload");
    expect(row?.classList.contains("drive-upload--choice")).toBe(true);
    const name = row?.querySelector(".drive-upload__name");
    expect(name?.getAttribute("title")).toBe("Proposal draft.docx");
    // The part that gives way, and the extension that does not.
    expect(name?.querySelector(".drive-upload__stem")?.textContent).toBe("Proposal draft");
    expect(name?.querySelector(".drive-upload__ext")?.textContent).toBe(".docx");
    // The choice is there to make.
    expect(row?.querySelectorAll(".drive-upload__actions button")).toHaveLength(3);

    // Canceled, the upload has ended: no choice waits.
    await queue.cancel(queue.snapshot()[0]?.key ?? "");
    await whenDom(() => head() === "ended");
    expect(document.querySelector(".drive-upload")?.classList.contains("drive-upload--choice")).toBe(false);
  });

  it("reports running uploads first, then choices to make, then how the uploads ended", () => {
    expect(summarize([task("done", 1), task("done", 2), task("failed", 3)])).toEqual({ kind: "ended", running: 0, choices: 0, done: 2, failed: 1, canceled: 0 });
    expect(summarize([task("failed", 1), task("canceled", 2)])).toEqual({ kind: "ended", running: 0, choices: 0, done: 0, failed: 1, canceled: 1 });
    expect(summarize([task("conflict", 1), task("conflict", 2), task("done", 3)])).toEqual({ kind: "choice", running: 0, choices: 2, done: 1, failed: 0, canceled: 0 });
    expect(summarize([task("uploading", 1), task("waiting", 2), task("conflict", 3)])).toEqual({ kind: "running", running: 2, choices: 1, done: 0, failed: 0, canceled: 0 });
  });

  it("keeps a name without an extension whole", async () => {
    const queue = new UploadQueue();
    // A name already in My drive, so the upload waits and the row stays.
    queue.add([new File(["x"], "Photos")], "personal", null);
    await whenAll(queue, "conflict");
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    root.render(<UploadPanel queue={queue} />);
    await whenDom(() => document.querySelector(".drive-upload__stem") !== null);
    expect(document.querySelector(".drive-upload__stem")?.textContent).toBe("Photos");
    expect(document.querySelector(".drive-upload__ext")).toBeNull();
  });
});
