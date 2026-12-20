// Other editors' markup with a meaning in our model: Slack's paragraph breaks.
import type { El } from "../arena.ts";
import type { Flow } from "./flow.ts";
import type { Ctx, Handler, Reader } from "./mod.ts";

export function handler(el: El): Handler | undefined {
  const slack = el.attr("data-stringify-type") === "paragraph-break";
  return slack ? paragraphBreak : undefined;
}

function paragraphBreak(_r: Reader, _el: El, _ctx: Ctx, flow: Flow): void {
  flow.flush();
}
