import { PdfAnnotationSubtype, type PdfAnnotationObject } from "@embedpdf/models";
import { describe, expect, it } from "vitest";

import { fingerprint, fromShared, isShared, plan, sameAnnotation, toShared, type SharedAnnotation } from "./annots";

const rect = (x: number, y: number, width = 20, height = 20) => ({ origin: { x, y }, size: { width, height } });
const note = (id: string, x: number, contents = "Example note"): SharedAnnotation => ({ id, type: PdfAnnotationSubtype.TEXT, pageIndex: 0, rect: rect(x, 40), contents, strokeColor: "#F2C94C" });
const highlight = (id: string, x: number): SharedAnnotation => ({ id, type: PdfAnnotationSubtype.HIGHLIGHT, pageIndex: 0, rect: rect(x, 90, 120, 12), segmentRects: [rect(x, 90, 120, 12)], strokeColor: "#f2c94c" });

describe("annotation JSON", () => {
  it("turns dates into strings and back", () => {
    const created = new Date("2026-12-20T10:00:00.000Z");
    const shared = toShared({ ...note("a", 10), created } as unknown as PdfAnnotationObject);
    expect(shared.created).toBe("2026-12-20T10:00:00.000Z");
    expect(fromShared(shared).created).toEqual(created);
  });

  it("treats ids, times, author and colour case as the same annotation", () => {
    const one = { ...note("a", 10.004), modified: "2026-12-20T10:00:00.000Z", author: "Ada Example" };
    const two = { ...note("b", 10.001), strokeColor: "#f2c94c", author: "Ben Example" };
    expect(sameAnnotation(one, two)).toBe(true);
    expect(sameAnnotation(one, { ...two, contents: "Other" })).toBe(false);
    expect(sameAnnotation(one, { ...two, rect: rect(30, 40) })).toBe(false);
  });

  it("keeps form fields, links and popups out of the room", () => {
    expect(isShared({ type: PdfAnnotationSubtype.WIDGET })).toBe(false);
    expect(isShared({ type: PdfAnnotationSubtype.LINK })).toBe(false);
    expect(isShared({ type: PdfAnnotationSubtype.POPUP })).toBe(false);
    expect(isShared({ type: PdfAnnotationSubtype.INK })).toBe(true);
  });
});

describe("plan", () => {
  it("matches by id, creates the room's new ones and removes the ones the room deleted", () => {
    const steps = plan([note("a", 10), note("gone", 200)], [note("a", 10), highlight("h", 50)]);
    expect(steps.create.map((one) => one.id)).toEqual(["h"]);
    expect(steps.remove.map((one) => one.id)).toEqual(["gone"]);
    expect(steps.update).toEqual([]);
  });

  it("matches an annotation the file opened under another id by place and text", () => {
    // EmbedPDF names an annotation without /NM at random each time a file opens.
    const steps = plan([note("random-2", 10)], [note("random-1", 10)]);
    expect(steps.aliases.get("random-1")).toBe("random-2");
    expect(steps).toMatchObject({ create: [], remove: [], update: [] });
    expect(fingerprint(note("x", 10))).toBe(fingerprint(note("y", 10.02)));
  });

  it("updates with the file's own id when the room changed an annotation", () => {
    const steps = plan([note("local", 10)], [note("room", 10, "Changed")], new Map([["room", "local"]]));
    expect(steps.update).toEqual([{ ...note("room", 10, "Changed"), id: "local" }]);
  });

  it("leaves file-only annotations alone", () => {
    const link: SharedAnnotation = { id: "l", type: PdfAnnotationSubtype.LINK, pageIndex: 0, rect: rect(0, 0) };
    expect(plan([link], []).remove).toEqual([]);
  });
});
