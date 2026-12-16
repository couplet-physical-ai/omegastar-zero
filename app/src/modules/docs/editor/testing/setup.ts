// The one jsdom setup every editor and schema test imports first (testing/setup.test.ts checks that they do).
// jsdom has no layout: ProseMirror's coordsAtPos/scrollToSelection and the popovers read these. Lazy chunks a test
// started are awaited before the next test and before the file ends, so none loads into a torn-down environment.
import { appendFileSync } from "node:fs";
import { afterAll, afterEach, expect, vi } from "vitest";
import { cleanup } from "@testing-library/react";
import * as Y from "yjs";
import { Observable, ObservableV2 } from "lib0/observable";
import { liveLifetimes, startedCount, trackLifetimes } from "./timers";

// Dates format in UTC on every machine, as the suite expects.
process.env.TZ = "UTC";

const empty = () => new DOMRect(0, 0, 0, 0);
const none = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= empty;
Range.prototype.getClientRects ??= none;
Element.prototype.scrollIntoView ??= () => {};
document.elementFromPoint ??= () => null;
(globalThis as { ClipboardEvent?: unknown }).ClipboardEvent ??= class extends Event {
  clipboardData = null;
};

// Tests build the full editor on a shared, often loaded box: 5 s is wall time, not correctness; a hang still fails.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
// At the end of the file (runs last: after hooks run in reverse), unmount everything rendered, let Tiptap destroy
// the editors (useEditor destroys 1 ms after unmount): nothing editor code started may still be live. No skip list.
const tick = setTimeout;
const protos = (...cs: { prototype: unknown }[]) => cs.map((c) => c.prototype as Record<string, (...a: never[]) => unknown>);
trackLifetimes({ on: protos(Observable, ObservableV2), types: protos(Y.AbstractType) });
afterAll(async () => {
  cleanup();
  await new Promise((r) => tick(r, 10));
  const leaks = liveLifetimes();
  if (leaks.length) throw new Error(`editor timers, listeners or observers still live at teardown (end them on unmount/destroy):\n${leaks.join("\n")}`);
  const out = process.env.OS_TEARDOWN_LOG;
  if (out) appendFileSync(out, `teardown check: 0 live (${startedCount()} started) ${expect.getState().testPath ?? "?"}\n`);
});
afterEach(() => vi.dynamicImportSettled());
// Recover notices are kept per (person, page) on this computer: none carries into the next test.
afterEach(() => {
  for (const k of Object.keys(localStorage)) if (k.startsWith("omz.docs.recover.")) localStorage.removeItem(k);
});
afterAll(() => vi.dynamicImportSettled());
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
