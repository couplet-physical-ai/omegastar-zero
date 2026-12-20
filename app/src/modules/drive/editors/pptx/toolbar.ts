// The OMZ toolbar for a presentation: plain-labelled actions that drive pptx-react-viewer through its handle.
import type { PptxElement } from "ooxml-core/pptx";
import { wholeTextStylePatch } from "ooxml-ui/pptx";
import type { PowerPointViewerHandle } from "pptx-react-viewer/no-i18next";

import type { ToolbarAction } from "../shared/types";

/** The part of the viewer's handle the toolbar uses (the real handle, or a stand-in in tests). */
export type DeckHandle = Pick<
  PowerPointViewerHandle,
  | "undo"
  | "redo"
  | "canUndo"
  | "canRedo"
  | "goPrev"
  | "goNext"
  | "getActiveSlideIndex"
  | "getSlideCount"
  | "addSlide"
  | "duplicateSlides"
  | "deleteSlides"
  | "getSelectedElementIds"
  | "getElementById"
  | "updateElement"
  | "addElement"
  | "setMode"
  | "getMode"
  | "zoomIn"
  | "zoomOut"
  | "zoomReset"
>;

export interface ToolbarContext {
  deck: DeckHandle;
  readOnly: boolean;
  /** Slide size in px, for placing a new text box in the middle. */
  canvas: { width: number; height: number };
  /** Opens the image picker; the picked file is inserted by the caller. */
  pickImage: () => void;
}

type TextLike = PptxElement & { textStyle?: { bold?: boolean; italic?: boolean }; textSegments?: { style?: { bold?: boolean; italic?: boolean } }[] };

/** The selected elements that carry text. */
function selectedText(deck: DeckHandle): TextLike[] {
  return deck
    .getSelectedElementIds()
    .map((id) => deck.getElementById(id) as TextLike | undefined)
    .filter((element): element is TextLike => Boolean(element && ("text" in element || "textSegments" in element || "textStyle" in element)));
}

/** Whether every run of every selected text element has the style on. */
export function styleOn(elements: readonly TextLike[], key: "bold" | "italic"): boolean {
  if (elements.length === 0) return false;
  return elements.every((element) => {
    const runs = element.textSegments ?? [];
    if (runs.length > 0) return runs.every((run) => run.style?.[key] ?? element.textStyle?.[key] ?? false);
    return element.textStyle?.[key] ?? false;
  });
}

/** Turns bold or italic on for the whole of each selected text element, or off when it is on for all of them. */
export function toggleStyle(deck: DeckHandle, key: "bold" | "italic"): void {
  const elements = selectedText(deck);
  const next = !styleOn(elements, key);
  for (const element of elements) deck.updateElement(element.id, wholeTextStylePatch(element, { [key]: next }));
}

/** A new text box in the middle of the slide, selected so it can be typed into with a double click. */
export function insertTextBox(deck: DeckHandle, canvas: { width: number; height: number }): string | undefined {
  const width = Math.round(canvas.width * 0.4);
  const height = 60;
  return deck.addElement({
    id: "omz-text",
    type: "text",
    x: Math.round((canvas.width - width) / 2),
    y: Math.round((canvas.height - height) / 2),
    width,
    height,
    text: "Text",
    textStyle: { fontSize: 24 },
  } as PptxElement);
}

/** The actions for the frame's toolbar, from the deck as it is now. */
export function toolbarActions({ deck, readOnly, canvas, pickImage }: ToolbarContext): ToolbarAction[] {
  const index = deck.getActiveSlideIndex();
  const count = deck.getSlideCount();
  const nav: ToolbarAction[] = [
    { id: "prev", label: "Previous slide", icon: "chevronLeft", group: "slide", disabled: index <= 0, run: () => deck.goPrev() },
    { id: "next", label: "Next slide", icon: "chevronRight", group: "slide", disabled: index >= count - 1, run: () => deck.goNext() },
  ];
  if (deck.getMode() === "present") {
    return [...nav, { id: "end-show", label: "End slide show", icon: "close", group: "view", run: () => deck.setMode(readOnly ? "preview" : "edit") }];
  }
  const view: ToolbarAction[] = [
    { id: "present", label: "Present", icon: "video", group: "view", run: () => deck.setMode("present") },
    {
      id: "zoom",
      label: "Zoom",
      icon: "search",
      group: "view",
      secondary: true,
      menu: [
        { id: "zoom-in", label: "Zoom in", run: () => deck.zoomIn() },
        { id: "zoom-out", label: "Zoom out", run: () => deck.zoomOut() },
        { id: "zoom-fit", label: "Fit", run: () => deck.zoomReset() },
      ],
    },
  ];
  if (readOnly) return [...nav, ...view];
  const text = selectedText(deck);
  return [
    { id: "undo", label: "Undo", group: "history", disabled: !deck.canUndo(), run: () => deck.undo() },
    { id: "redo", label: "Redo", group: "history", disabled: !deck.canRedo(), run: () => deck.redo() },
    ...nav,
    { id: "new-slide", label: "New slide", icon: "plus", group: "slides", run: () => deck.addSlide(index) },
    { id: "duplicate-slide", label: "Duplicate slide", icon: "copy", group: "slides", secondary: true, run: () => deck.duplicateSlides([index]) },
    { id: "delete-slide", label: "Delete slide", icon: "trash", group: "slides", secondary: true, disabled: count <= 1, run: () => deck.deleteSlides([index]) },
    { id: "bold", label: "Bold", group: "text", active: styleOn(text, "bold"), disabled: text.length === 0, run: () => toggleStyle(deck, "bold") },
    { id: "italic", label: "Italic", group: "text", active: styleOn(text, "italic"), disabled: text.length === 0, run: () => toggleStyle(deck, "italic") },
    { id: "text-box", label: "Text box", group: "insert", run: () => insertTextBox(deck, canvas) },
    { id: "image", label: "Image", group: "insert", secondary: true, run: pickImage },
    ...view,
  ];
}
