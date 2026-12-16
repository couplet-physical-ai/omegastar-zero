// Print rules load as a media="print" stylesheet: off first paint's critical path, applied when printing.
import href from "./print.css?url";

let added = false;

export function addPrintStyles(): void {
  if (added || typeof document === "undefined") return;
  added = true;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.media = "print";
  link.href = href;
  link.dataset.osDocPrint = "";
  document.head.appendChild(link);
}
