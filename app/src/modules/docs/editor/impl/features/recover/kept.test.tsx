// @vitest-environment jsdom
// A notice is the only place its text lives, so it outlives a reload: kept on this computer per (person, page) until
// dismissed, shown in that person's other tabs on the page, never to another person; when it cannot be kept, it says so.
import "../../../testing/setup";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent } from "@testing-library/react";
import * as Y from "yjs";
import { caretEnd, caretIn, editorIn, flush, mountAs, notices, p, pair, settle, type } from "./testkit";
import { keptKey } from "./kept";
import { storeOf } from "./store";

const P0 = "p0aaaaaaaa";
const P1 = "p1aaaaaaaa";
const P2 = "p2aaaaaaaa";
const box = () => document.body.querySelector<HTMLElement>(".os-recover [role=status]");

/** A deletes the block B is typing in: B's " lost words" can only go to B's notice. */
async function lost() {
  const env = pair({ type: "doc", content: [p("zero line", P0), p("first block", P1), p("second block", P2)] });
  await flush();
  caretIn(env.ea(), P1, 1);
  act(() => void env.ea().commands.osDeleteBlock());
  caretEnd(env.eb(), P1);
  type(env.eb(), " lost words");
  await settle(env.a, env.b);
  expect(notices(env.eb())).toEqual([" lost words"]);
  return env;
}

/** Another tab, or the page after a reload: a new editor on a copy of the doc. */
async function open(from: Y.Doc, person: string, page: string) {
  const y = new Y.Doc();
  Y.applyUpdate(y, Y.encodeStateAsUpdate(from));
  const r = mountAs(y, person, page);
  await flush();
  return { r, ed: () => editorIn(r.container) };
}

afterEach(() => vi.restoreAllMocks());

describe("recover notices are kept until dismissed", () => {
  it("after a reload the same person sees the notice again (text and block), until Dismiss", async () => {
    const { b, page, unmount } = await lost();
    unmount();
    expect(box()).toBeNull();
    const again = await open(b, "b", page);
    expect(notices(again.ed())).toEqual([" lost words"]);
    await vi.waitFor(() => expect(box()?.querySelector(".os-recover-text")?.textContent).toBe(" lost words"));
    expect(box()!.querySelector(".os-recover-where")?.textContent).toBe("In \u201cfirst block\u201d");
    act(() => void fireEvent.click(box()!.querySelectorAll("button")[1]!));
    again.r.unmount();
    const third = await open(b, "b", page);
    expect([notices(third.ed()), localStorage.getItem(keptKey("b", page))]).toEqual([[], null]);
    third.r.unmount();
  });

  it("another person on the same page and computer never sees it; the same person on another page neither", async () => {
    const { b, page, unmount } = await lost();
    unmount();
    const other = await open(b, "a", page);
    const elsewhere = await open(b, "b", `${page}x`);
    expect([notices(other.ed()), notices(elsewhere.ed()), box()]).toEqual([[], [], null]);
    other.r.unmount();
    elsewhere.r.unmount();
  });

  it("a second tab of the same person shows it, and Dismiss in one tab clears both", async () => {
    const env = pair({ type: "doc", content: [p("zero line", P0), p("first block", P1), p("second block", P2)] });
    await flush();
    const tab2 = await open(env.b, "b", env.page);
    caretIn(env.ea(), P1, 1);
    act(() => void env.ea().commands.osDeleteBlock());
    caretEnd(env.eb(), P1);
    type(env.eb(), " lost words");
    await settle(env.a, env.b);
    const key = keptKey("b", env.page);
    act(() => void window.dispatchEvent(new StorageEvent("storage", { key })));
    expect([notices(env.eb()), notices(tab2.ed())]).toEqual([[" lost words"], [" lost words"]]);
    const id = JSON.parse(localStorage.getItem(key)!)[0].id as number;
    act(() => void storeOf(tab2.ed())!.dismiss(id));
    act(() => void window.dispatchEvent(new StorageEvent("storage", { key })));
    expect([notices(env.eb()), notices(tab2.ed())]).toEqual([[], []]);
    tab2.r.unmount();
    env.unmount();
  });

  it("when this computer cannot keep it (private mode, full quota), the notice says to copy it now", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    const { eb, unmount } = await lost();
    await vi.waitFor(() => expect(box()?.textContent).toContain("Not kept on this computer: copy it before you leave the page."));
    expect(notices(eb())).toEqual([" lost words"]);
    unmount();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
