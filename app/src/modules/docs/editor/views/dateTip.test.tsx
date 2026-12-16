// @vitest-environment jsdom
// A date's full form never needs a mouse: the visible text is the date with its year (and `datetime`), and the
// tooltip (weekday + day relative to today, lazy) is set on hover, on focus and on keyboard selection in the editor.
import "../testing/setup";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { NodeSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import { DocStatic } from "../DocStatic";
import DocEditorImpl from "../impl/DocEditorImpl";
import { pmSchema } from "../../schema/pm";
import type { DocServices } from "../types";

const services = { openLink: () => {} } as unknown as DocServices;
const DOC = { type: "doc", content: [{ type: "paragraph", attrs: { blockId: "p1aaaaaaaa" }, content: [{ type: "text", text: "Due " }, { type: "date", attrs: { date: "2026-11-18" } }] }] };
const FULL = "Wednesday, November 18, 2026";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("date tooltip", () => {
  it("static: the visible text is the full date with its year; markup carries no time-dependent title", () => {
    const r = render(<DocStatic doc={DOC} width="narrow" services={services} />);
    const time = r.container.querySelector(".os-date time")!;
    expect(time.getAttribute("datetime")).toBe("2026-11-18");
    expect(time.textContent).toBe("Nov 18, 2026");
    expect(time.hasAttribute("title")).toBe(false);
  });

  it("focus sets the full form, as hover does", async () => {
    // The relative day depends on today: pin it to the day after the date (only Date is faked; timers stay real).
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 19, 12));
    const r = render(<DocStatic doc={DOC} width="narrow" services={services} />);
    const time = r.container.querySelector<HTMLElement>(".os-date time")!;
    fireEvent.focusIn(time);
    await waitFor(() => expect(time.title).toContain(FULL));
    expect(time.title).toBe(`Yesterday · ${FULL}`);
  });

  it("in the editor, selecting the date from the keyboard (a node selection, as the arrow keys make) sets it", async () => {
    const ydoc = new Y.Doc();
    prosemirrorJSONToYXmlFragment(pmSchema(), DOC, ydoc.getXmlFragment("default"));
    const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
    const r = render(<DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
    await act(async () => new Promise((res) => setTimeout(res, 0)));
    const pm = r.container.querySelector(".ProseMirror") as HTMLElement & { editor: Editor };
    const time = pm.querySelector<HTMLElement>(".os-date time")!;
    expect(time.hasAttribute("title")).toBe(false);
    act(() => void pm.editor.view.dispatch(pm.editor.state.tr.setSelection(NodeSelection.create(pm.editor.state.doc, 5))));
    await waitFor(() => expect(pm.querySelector<HTMLElement>(".os-date time")!.title).toContain(FULL));
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
