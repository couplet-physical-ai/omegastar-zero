// Clipboard and drag data: which pastes/drops are files to upload, and which are a bare URL on its own line.
import { urlAllowed } from "../../../../schema/url";
import { MAX_URL } from "./insert";

type Data = Pick<DataTransfer, "getData" | "types" | "files"> & { items?: DataTransfer["items"] };

export function clipboardFiles(data: Data | null): File[] {
  if (!data) return [];
  const files = Array.from(data.files ?? []);
  if (files.length) return files;
  return Array.from(data.items ?? [])
    .filter((i) => i.kind === "file")
    .map((i) => i.getAsFile())
    .filter((f): f is File => !!f);
}

/** HTML whose only content is images ("Copy image" in a browser puts an <img> next to the bitmap). */
function onlyImages(html: string): boolean {
  if (typeof DOMParser === "undefined") return false;
  const body = new DOMParser().parseFromString(html, "text/html").body;
  return !!body.querySelector("img") && !(body.textContent ?? "").trim();
}

/** Files win unless the clipboard also has real text or a table (Excel and Numbers put a PNG of the range next to it). */
export function wantsFiles(data: Data | null): boolean {
  const files = clipboardFiles(data);
  if (!data || !files.length) return false;
  const html = data.getData("text/html");
  if (/<table[\s>]/i.test(html)) return false;
  const text = data.getData("text/plain").trim();
  if (!text) return true;
  if (text.split(/\s*[\r\n]+\s*/).every((line) => files.some((f) => f.name === line))) return true;
  return !!html && onlyImages(html);
}

export const dragHasFiles = (data: Pick<DataTransfer, "types"> | null): boolean => !!data && Array.from(data.types).includes("Files");

/** The clipboard is one URL with an explicit scheme (http, https or omegastar), nothing else. */
export function bareUrl(data: Data | null): string | null {
  const text = data?.getData("text/plain").trim() ?? "";
  if (!text || text.length > MAX_URL || /\s/.test(text)) return null;
  if (!/^(https?:\/\/[^/?#\s]+|omegastar:\/\/\S+)/i.test(text)) return null;
  return urlAllowed(text, ["http", "https", "omegastar"]) ? text : null;
}
