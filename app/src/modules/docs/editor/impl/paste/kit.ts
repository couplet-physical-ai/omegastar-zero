// The paste kit, one lazy chunk: HTML cleaning, markdown (marked + DOMPurify).
import { cleanPastedHtml } from "./clean";
import { seal, type Cleaned } from "./insert";

export { cleanPastedHtml };
/** Foreign HTML for insertClean: the cleaner's output, sealed. */
export const cleanForInsert = (html: string, trim?: (s: string) => string): Cleaned => seal({ html: cleanPastedHtml(html, trim) });
export { markdownToHtml, markdownToSafeHtml } from "./markdown";
