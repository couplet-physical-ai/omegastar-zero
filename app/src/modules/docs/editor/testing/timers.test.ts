// @vitest-environment jsdom
// The teardown check (setup.ts) sees what editor code started and left live: a timer, a page listener, a listener
// on the host's Y.Doc, a DOM observer; and stops seeing each once it is ended.
import "./setup";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { liveLifetimes } from "./timers";
import { markActive, markGone } from "../impl/carets";
import { onKeptChange } from "../impl/features/recover/kept";
import { anchorSpans, holdAnchors } from "../anchors";
import { subscribeTheme } from "../views/mermaid";

const at = (file: string, what: string) => expect.stringMatching(new RegExp(`src[\\\\/]modules[\\\\/]docs[\\\\/]editor[\\\\/]${file}:\\d+ ${what}$`));

it("a timer, by the line that started it, until cleared", () => {
  markActive(7);
  expect(liveLifetimes()).toEqual([at("impl[\\\\/]carets\\.ts", "setTimeout")]);
  markGone(7);
  expect(liveLifetimes()).toEqual([]);
});

it("a listener on window or document, until removed", () => {
  const stop = onKeptChange("k", () => {});
  expect(liveLifetimes()).toEqual([at("impl[\\\\/]features[\\\\/]recover[\\\\/]kept\\.ts", 'page listener "storage"')]);
  stop();
  // document's listeners go through the same (wrapped) EventTarget method.
  expect(document.addEventListener).toBe(EventTarget.prototype.addEventListener);
  expect(liveLifetimes()).toEqual([]);
});

const fn = () => {};

it("a bare global addEventListener/removeEventListener (no `this`, as shell code calls it) works and is not tracked", () => {
  const add = window.addEventListener;
  const remove = window.removeEventListener;
  expect(() => {
    add("focus", fn);
    remove("focus", fn);
  }).not.toThrow();
  expect(liveLifetimes()).toEqual([]);
});

it("a listener on the host's Y.Doc (the anchor cache), until its last holder releases it", () => {
  const doc = new Y.Doc();
  const frag = doc.getXmlFragment("default");
  const release = holdAnchors(frag);
  anchorSpans(frag, { quote: "x" } as never);
  expect(liveLifetimes()).toEqual([at("anchors\\.ts", 'Yjs/awareness listener "beforeObserverCalls"')]);
  release();
  expect(liveLifetimes()).toEqual([]);
  anchorSpans(frag, { quote: "x" } as never);
  expect(liveLifetimes()).toEqual([]);
});

it("a DOM observer, until disconnected", () => {
  const stop = subscribeTheme(() => {});
  expect(liveLifetimes()).toEqual([at("views[\\\\/]mermaid\\.tsx", "MutationObserver")]);
  stop();
  expect(liveLifetimes()).toEqual([]);
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
