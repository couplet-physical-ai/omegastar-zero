// How OMZ sets EmbedPDF's annotation tools. Plain code with no DOM, so tests under node use it on the real plugin.
import type { AnnotationCapability } from "@embedpdf/plugin-annotation";

/**
 * A note is placed with one tap; the next tap selects again instead of placing another.
 * A drawn stroke goes into the file's room as soon as the pen lifts, so the bar says Saving, then Saved.
 * By default EmbedPDF waits 800 ms for another stroke, and until then the room hears nothing.
 * Once drawn, a stroke is not selected. The pen stays ready for the next one, with no handles or menu in the way.
 */
export function tuneTools(annotations: AnnotationCapability): void {
  const note = annotations.getTool("textComment");
  if (note) annotations.addTool({ ...note, behavior: { ...note.behavior, deactivateToolAfterCreate: true } });
  const ink = annotations.getTool("ink");
  if (ink) annotations.addTool({ ...ink, behavior: { ...ink.behavior, commitDelay: 0, selectAfterCreate: false } });
}
