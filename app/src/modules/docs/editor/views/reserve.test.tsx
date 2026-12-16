// @vitest-environment jsdom
// What this computer keeps for one person (reserved heights, recent lists) is theirs alone: keyed by person,
// never read for another, nothing kept without one, and the shared keys of older versions are dropped.
import "../testing/setup";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { DocStatic } from "../DocStatic";
import DocEditorImpl from "../impl/DocEditorImpl";
import { pmSchema } from "../../schema/pm";
import { rememberHeight, reserveFor, reservedHeight, sourceKey } from "./reserve";
import { pushRecent, readRecent, recentFor } from "../impl/features/inline/recent";
import type { DocServices } from "../types";

vi.mock("katex", () => ({ default: { renderToString: () => "<span>x</span>" } }));

const isName = (x: unknown): x is { name: string } => !!x && typeof (x as { name?: unknown }).name === "string";
const keys = () => Object.keys(localStorage).toSorted();
const TEX = "x^2";
const doc = { type: "doc", content: [{ type: "mathBlock", attrs: { blockId: "mathblk01" }, content: [{ type: "text", text: TEX }] }] };
const reservedIn = (el: HTMLElement) => (el.querySelector(".os-mathblock-out") as HTMLElement).style.minHeight;

beforeEach(() => localStorage.clear());
afterAll(() => localStorage.clear());

describe("reserved heights", () => {
  it("nothing is read or kept before a person is named; then only under their key; the editor drops the shared v1", () => {
    localStorage.setItem("omz.docs.reserve.v1", JSON.stringify({ [sourceKey("math", TEX)]: 99 }));
    rememberHeight(sourceKey("math", TEX), 120);
    expect(reservedHeight(sourceKey("math", TEX))).toBeUndefined();
    expect(keys()).toEqual(["omz.docs.reserve.v1"]);
    reserveFor("person-a");
    expect(reservedHeight(sourceKey("math", TEX))).toBeUndefined();
    rememberHeight(sourceKey("math", TEX), 120);
    expect(keys()).toEqual(["omz.docs.reserve.v1", "omz.docs.reserve.v2.person-a"]);
    recentFor("person-a");
    expect(keys()).toEqual(["omz.docs.reserve.v2.person-a"]);
  });

  it("DocStatic paints a person's own reservation and never another's", () => {
    reserveFor("person-a");
    rememberHeight(sourceKey("math", TEX), 120);
    const a = render(<DocStatic doc={doc} person="person-a" width="narrow" />);
    expect(reservedIn(a.container)).toBe("120px");
    a.unmount();
    const b = render(<DocStatic doc={doc} person="person-b" width="narrow" />);
    expect(reservedIn(b.container)).toBe("");
    b.unmount();
    const again = render(<DocStatic doc={doc} width="narrow" />);
    expect(reservedIn(again.container)).toBe("");
    again.unmount();
  });
});

describe("recent lists", () => {
  it("are kept per person; the shared os-docs:recent-* lists of older versions go", () => {
    for (const n of ["people", "pages", "emoji"]) localStorage.setItem(`os-docs:recent-${n}`, JSON.stringify([{ name: "shared" }]));
    recentFor("person-d");
    pushRecent("people", { name: "Ada" }, (x) => x.name, isName);
    expect(keys()).toEqual(["omz.docs.recent.v2.person-d.people"]);
    expect(readRecent("people", isName)).toEqual([{ name: "Ada" }]);
    recentFor("person-b");
    expect(readRecent("people", isName)).toEqual([]);
    recentFor("person-d");
    expect(readRecent("people", isName)).toEqual([{ name: "Ada" }]);
  });
});

it("the live editor keeps both under its user", async () => {
  const ydoc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), doc, ydoc.getXmlFragment("default"));
  const user = { id: "person-c", name: "C", email: "c@example.com", color: "#1a237e" };
  const services = { openLink: () => {} } as unknown as DocServices;
  const r = render(<DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
  rememberHeight("math:k:1", 50);
  pushRecent("pages", { name: "Roadmap" }, (x) => x.name, isName);
  expect(keys()).toEqual(["omz.docs.recent.v2.person-c.pages", "omz.docs.reserve.v2.person-c"]);
  r.unmount();
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
