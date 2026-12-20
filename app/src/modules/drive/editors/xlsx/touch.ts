// On touch input, the spreadsheet's hidden text field takes the focus only once a cell edit starts.
// The element focuses that field after every tap, so that typing starts an edit.
// On a phone that focus raises the keyboard.
// The tap's own mousedown lands on a cell that cannot take the focus, so the page drops it and the keyboard closes.
// Each tap then waits on two keyboard slides and the page's layout after both.
// A double tap starts the edit, and the field takes the focus, and the keyboard opens, then.
// Mouse, pen and keys keep the element's typing to edit.
import type { XlsxEditorElement } from "@christophervr/xlsx-react-viewer";

/** The element's hidden text field for typing into a cell (class names from ooxml-ui's grid). */
const FIELD = ".xg-sink-input";

/** Installs the rule on one editor element; the returned function takes it off. */
export function keyboardOnEditOnly(element: XlsxEditorElement): () => void {
  const page = element.ownerDocument;
  const guarded = new Set<HTMLElement>();
  let touch = false;
  const editing = () => element.getToolbarProps().editing;
  // The element may build its grid again (a workbook or sheet that replaces it); every press looks for the field.
  const guard = () => {
    const field = element.shadowRoot?.querySelector<HTMLElement>(FIELD);
    if (!field || guarded.has(field)) return;
    guarded.add(field);
    Object.defineProperty(field, "focus", {
      configurable: true,
      value(this: HTMLElement, options?: FocusOptions) {
        if (touch && !editing()) return;
        HTMLElement.prototype.focus.call(this, options);
      },
    });
  };
  const press = (event: PointerEvent) => {
    touch = event.pointerType === "touch";
    guard();
  };
  const key = () => {
    touch = false;
  };
  page.addEventListener("pointerdown", press, { capture: true });
  page.addEventListener("keydown", key, { capture: true });
  guard();
  return () => {
    page.removeEventListener("pointerdown", press, { capture: true });
    page.removeEventListener("keydown", key, { capture: true });
    for (const field of guarded) Reflect.deleteProperty(field, "focus");
    guarded.clear();
  };
}
