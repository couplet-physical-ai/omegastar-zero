// @vitest-environment jsdom
// The live editor paints an include's page with DocStatic, which it loads with the include body (kit.Static), so
// DocStatic is not part of the editor's first load.
import "../testing/setup";
import { afterEach, expect, it } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import DocEditorImpl from "../impl/DocEditorImpl";
import { pmSchema } from "../../schema/pm";
import type { DocServices } from "../types";

afterEach(cleanup);

it("an include in the live editor shows the included page through the lazy DocStatic", async () => {
  const body = { type: "doc", content: [{ type: "paragraph", attrs: { blockId: "q1aaaaaaaa" }, content: [{ type: "text", text: "Included body" }] }] };
  const services = { getPage: async () => ({ title: "Source", doc: body }), openPage: () => {} } as unknown as DocServices;
  const ydoc = new Y.Doc();
  const doc = { type: "doc", content: [{ type: "include", attrs: { blockId: "i1aaaaaaaa", pageId: "0198a8f2-0000-7000-8000-f00000000000", targetBlockId: null } }] };
  prosemirrorJSONToYXmlFragment(pmSchema(), doc, ydoc.getXmlFragment("default"));
  const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
  const r = render(<DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
  await waitFor(() => expect(r.container.querySelector(".ProseMirror .os-doc--embedded")?.textContent).toContain("Included body"), { timeout: 10000 });
});
