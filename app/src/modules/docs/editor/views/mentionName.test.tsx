// @vitest-environment jsdom
// A mention chip names the person its id resolves to for this viewer, never the stored label a writer could set
// to anyone (e.g. Bob's id labelled "Alice Jones"). The label shows only while the lookup is pending, or marked when
// the id does not resolve; an inactive person and an id-less mention are marked too. DocStatic and the live editor.
import "../testing/setup";
import { describe, expect, it } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { AllSelection } from "@tiptap/pm/state";
import { DocStatic } from "../DocStatic";
import DocEditorImpl from "../impl/DocEditorImpl";
import { pmSchema } from "../../schema/pm";
import type { DocServices, PersonHit } from "../types";
import { NOT_ACTIVE, NOT_CONFIRMED, NOT_LINKED } from "../mentionText";

const noop = () => {};

const id = (n: number) => `0198a4c2-5b7e-7d3f-9a1b-2c3d4e5f6a${String(n).padStart(2, "0")}`;
const PEOPLE: Record<string, PersonHit | "fail"> = {
  [id(1)]: { id: id(1), email: "bob@example.com", name: "Bob Stone" },
  [id(2)]: { id: id(2), email: "cy@example.com", name: "Cy Old", active: false },
  [id(3)]: "fail",
};
const searchPeople = async (q: string): Promise<PersonHit[]> => {
  const p = PEOPLE[q];
  if (p === "fail") throw new Error("lookup failed");
  return p ? [p] : [];
};
const mention = (attrs: Record<string, unknown>) => ({ type: "mention", attrs });
const doc = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      attrs: { blockId: "p1aaaaaaaa" },
      content: [
        mention({ id: id(1), label: "Alice Jones" }),
        mention({ id: id(2), label: "Cy" }),
        mention({ id: id(3), label: "Dee" }),
        mention({ id: id(4), label: "Eve" }),
        mention({ email: "fay@example.com", label: "Fay" }),
      ],
    },
  ],
};
const WANT = [
  ["@Bob Stone", false, ""],
  ["@Cy Old", true, NOT_ACTIVE],
  ["@Dee", true, NOT_CONFIRMED],
  ["@Eve", true, NOT_CONFIRMED],
  ["@Fay", true, NOT_LINKED],
];
const tick = () => act(async () => new Promise((r) => setTimeout(r, 0)));
const chips = (root: Element) => [...root.querySelectorAll(".os-mention")].map((c) => [c.textContent, c.classList.contains("os-mention-none"), (c as HTMLElement).title]);
const busy = (root: Element) => [...root.querySelectorAll(".os-mention")].map((c) => c.getAttribute("aria-busy"));

describe("mention chips", () => {
  it("DocStatic: the resolved name, or the label marked; while pending, the label unmarked", async () => {
    let release = noop;
    const gate = new Promise<void>((r) => (release = r));
    const services = { openLink: () => {}, searchPeople: async (q: string) => (await gate, searchPeople(q)) } as unknown as DocServices;
    const r = render(<DocStatic doc={doc} width="narrow" services={services} pageId="p-static" />);
    await tick();
    expect(chips(r.container)).toEqual([["@Alice Jones", false, ""], ["@Cy", false, ""], ["@Dee", false, ""], ["@Eve", false, ""], ["@Fay", true, NOT_LINKED]]);
    expect(busy(r.container)).toEqual(["true", "true", "true", "true", null]);
    release();
    for (let i = 0; i < 5; i += 1) await tick();
    expect(chips(r.container)).toEqual(WANT);
    expect(busy(r.container)).toEqual([null, null, null, null, null]);
    const chip = r.container.querySelector(".os-mention")!;
    const copy = new Event("copy", { bubbles: true, cancelable: true });
    chip.dispatchEvent(copy);
    // Static copy is the browser's copy of the painted text (nothing handles it): a resolved chip copies the name.
    expect([copy.defaultPrevented, chip.textContent]).toEqual([false, "@Bob Stone"]);
    r.unmount();
  });

  it("the live editor paints the same chips", async () => {
    const ydoc = new Y.Doc();
    prosemirrorJSONToYXmlFragment(pmSchema(), doc, ydoc.getXmlFragment("default"));
    const awareness = new Awareness(ydoc);
    const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
    const services = { openLink: () => {}, searchPeople } as unknown as DocServices;
    const r = render(<DocEditorImpl ydoc={ydoc} awareness={awareness} pageId="p-live" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
    for (let i = 0; i < 8; i += 1) await tick();
    const pm = r.container.querySelector(".ProseMirror") as HTMLElement & { editor: { getText(): string; commands: { selectAll(): boolean }; view: { serializeForClipboard(s: unknown): { text: string } }; state: { doc: { slice(a: number, b: number): unknown; content: { size: number } } } } };
    expect(chips(pm)).toEqual(WANT);
    const { state, view } = pm.editor;
    const text = "@Bob Stone@Cy Old@Dee@Eve@Fay";
    act(() => void pm.editor.commands.selectAll());
    expect([pm.editor.getText(), view.serializeForClipboard(new AllSelection(state.doc as never).content()).text]).toEqual([text, text]);
    r.unmount();
    awareness.destroy();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
