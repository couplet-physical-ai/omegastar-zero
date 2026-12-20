// @vitest-environment happy-dom
// The Word editor opens early.
// The frame mounts it while the room syncs, and it reads the file meanwhile.
// Once the room has synced, it mounts Folio on that document.
// Folio does not read the file again, and the file saves as it does when Folio reads it itself.
// Each step waits on what the editor reports, never on a timer.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { openCanonicalRoomBase } from "@stll/folio-core/canonical/canonicalRoomBase";
import { serveCanonicalYjsRoom } from "@stll/folio-core/controller/canonicalYjsRoom";
import { holdsUniqueSeedIds } from "@stll/folio-core/docx/canonicalSessionInput";
import { unzipDocx } from "@stll/folio-core/docx/unzip";
import { DocumentLoaderManager } from "@stll/folio-core/managers/DocumentLoaderManager";
import type { Document } from "@stll/folio-core/types/document";
import { DocxEditor, type DocxEditorRef } from "@stll/folio-react";
import { getFolioMessages } from "@stll/folio-react/messages";
import { createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";

import type { OfficeEditorApi, OfficeEditorProps, ToolbarAction } from "../shared/types";
import DocxFileEditor from "./index";
import { openDocx } from "./open";

vi.mock("./open", async (importOriginal) => {
  const real = await importOriginal<typeof import("./open")>();
  return { openDocx: vi.fn(real.openDocx) };
});
const { openDocx: readDocx } = await vi.importActual<typeof import("./open")>("./open");

// React schedules its own renders here: each step waits on a latch the editor opens.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;

const SAMPLE = new Uint8Array(readFileSync(join(__dirname, "fixtures", "sample.docx")));

interface Latch<T> {
  promise: Promise<T>;
  open(value: T): void;
}
function latch<T = void>(): Latch<T> {
  const held: { open?: (value: T) => void } = {};
  const promise = new Promise<T>((resolve) => (held.open = resolve));
  return { promise, open: (value) => held.open?.(value) };
}

const roots: Root[] = [];
const stops: (() => void)[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) root.unmount();
  for (const stop of stops.splice(0)) stop();
  vi.restoreAllMocks();
  vi.mocked(openDocx).mockClear();
  document.body.innerHTML = "";
});

/** The file's room as the server holds it, with Folio's authority; a client joins it when `sync` runs. */
async function room() {
  const server = new Y.Doc();
  const relay = Symbol("relay");
  const base = (await openCanonicalRoomBase(SAMPLE.slice().buffer)).unwrap();
  const authority = serveCanonicalYjsRoom({ doc: server, snapshot: base.snapshot, document: base.document }).unwrap();
  stops.push(() => authority.stop());
  const doc = new Y.Doc();
  let writes = 0;
  doc.on("update", (_update: Uint8Array, origin: unknown) => {
    if (origin !== relay) writes += 1;
  });
  return {
    doc,
    /** Writes the editor made into its copy of the room. */
    writes: () => writes,
    /** The room's first sync, then a relay both ways. */
    sync() {
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(server), relay);
      server.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin !== doc) queueMicrotask(() => Y.applyUpdate(doc, update, relay));
      });
      doc.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin !== relay) queueMicrotask(() => Y.applyUpdate(server, update, doc));
      });
    },
  };
}

function editorProps(doc: Y.Doc, toolbar: Latch<void>, api: { current: OfficeEditorApi | null }): OfficeEditorProps {
  const awareness = new Awareness(doc);
  awareness.setLocalStateField("user", { id: "ada", name: "Ada Example", color: "#3f6fb5" });
  return {
    item: { id: "file-1", name: "sample.docx", kind: "file" } as never,
    bytes: SAMPLE,
    doc,
    awareness,
    seeder: false,
    seeded: () => undefined,
    readOnly: false,
    compact: false,
    setApi: (next) => (api.current = next),
    setToolbar: (next: readonly ToolbarAction[]) => {
      if (next.length) toolbar.open();
    },
    onChange: () => undefined,
  };
}

const documentXml = async (file: Blob | Uint8Array): Promise<string> => (await unzipDocx(file instanceof Uint8Array ? file.slice().buffer : await file.arrayBuffer())).documentXml ?? "";

/** What Folio saves when it reads the file itself (its `documentBuffer`), with no room. */
async function savedByFolio(): Promise<string> {
  const ref = createRef<DocxEditorRef>();
  const ready = latch();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  root.render(
    <IntlProvider locale="en" messages={getFolioMessages("en")}>
      <DocxEditor
        ref={ref}
        accessibleName="sample.docx"
        documentBuffer={SAMPLE.slice()}
        showToolbar={false}
        onCompatibilityChange={() => ref.current?.ensureEditorView({ focus: false })}
        onEditorViewReady={(view) => view && ready.open()}
      />
    </IntlProvider>,
  );
  await ready.promise;
  const saved = await ref.current?.save({ onDiagnostic: () => undefined });
  if (!saved) throw new Error("Folio saved nothing");
  return documentXml(new Uint8Array(saved));
}

describe("the Word editor, opened beside the room's sync", () => {
  it("reads the file while the room syncs, then mounts Folio on that document without reading it again", async () => {
    const buffers = vi.spyOn(DocumentLoaderManager.prototype, "loadBuffer");
    const parsed = vi.spyOn(DocumentLoaderManager.prototype, "loadParsedDocument");
    const live = await room();
    const toolbar = latch();
    const api = { current: null as OfficeEditorApi | null };
    const props = editorProps(live.doc, toolbar, api);
    const reading = latch<Promise<Document | null>>();
    vi.mocked(openDocx).mockImplementationOnce((bytes) => {
      const read = readDocx(bytes);
      reading.open(read);
      return read;
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.push(root);
    root.render(<DocxFileEditor {...props} synced={false} />);

    // The read starts at mount, before the room synced; Folio is not there and nothing goes into the room.
    const read = await reading.promise;
    if (!read) throw new Error("the file did not open");
    expect(holdsUniqueSeedIds(read)).toBe(true);
    expect(host.querySelector('[data-testid="folio-editor"]')).toBeNull();
    expect(live.writes()).toBe(0);

    // The room syncs: Folio mounts on the document read meanwhile and joins the room.
    live.sync();
    root.render(<DocxFileEditor {...props} synced />);
    await toolbar.promise;
    expect(host.querySelector('[data-testid="folio-editor"]')).not.toBeNull();
    expect(openDocx).toHaveBeenCalledTimes(1);
    expect(buffers).not.toHaveBeenCalled();
    expect(parsed).toHaveBeenCalledTimes(1);
    expect(parsed.mock.calls[0]?.[0]).toBe(read);

    // The file it saves is the one Folio saves when it reads the bytes itself.
    const saved = await api.current?.exportFile();
    if (!saved) throw new Error("no export");
    expect(await documentXml(saved)).toBe(await savedByFolio());
  });
});
