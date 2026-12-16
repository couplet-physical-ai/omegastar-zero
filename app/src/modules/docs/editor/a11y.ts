// Screen-reader labels shared by the live editor and DocStatic.
/** A fixed name: the item's own text is read right after the box, and a copy of it in an attribute is text an agent
 * editing the HTML would match first (an edit nobody sees). */
export function taskItemLabel(checked: boolean): string {
  return checked ? "Completed task" : "Open task";
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
