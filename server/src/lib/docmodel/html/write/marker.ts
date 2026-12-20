// Render markers represent content this version cannot show or where the page budget stopped the read.
// The editor placeholder has no attrs or content.
import type { Node } from "../../model.ts";
import { CUT, CUT_LABEL, UNKNOWN_LABEL } from "../../render/marker.ts";
import type { W } from "./mod.ts";

export { isBlock, isInline } from "../../render/marker.ts";

/** `div.os-unknown` among blocks, or `div.os-cut` with its sentence. */
export function block(w: W, n: Node): void {
  const [cls, label] = n.type === CUT ? ["os-cut", CUT_LABEL] : ["os-unknown", UNKNOWN_LABEL];
  w.raw("<div");
  w.attr("class", cls);
  w.raw(">");
  w.text(label);
  w.raw("</div>");
}

/** `span.os-unknown` inside a textblock. */
export function inline(w: W, _n: Node): void {
  w.raw('<span class="os-unknown">');
  w.text(UNKNOWN_LABEL);
  w.raw("</span>");
}
