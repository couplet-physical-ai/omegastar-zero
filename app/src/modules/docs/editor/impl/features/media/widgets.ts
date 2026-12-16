// DOM for pending uploads (decoration widgets, local only). Built with createElement/textContent, never innerHTML.
import type { Upload } from "./state";
import { formatBytes } from "../../../views/media";

export interface UploadActions {
  retry(id: string): void;
  remove(id: string): void;
}

const SVG = "http://www.w3.org/2000/svg";
const ICONS: Record<string, string[]> = {
  alert: ["M12 2a10 10 0 1 0 0 20a10 10 0 1 0 0-20", "M12 8v4", "M12 16h.01"],
  file: ["M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z", "M14 2v4a2 2 0 0 0 2 2h4"],
};

function icon(name: string, size: number): SVGSVGElement {
  const s = document.createElementNS(SVG, "svg");
  for (const [k, v] of Object.entries({ width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) s.setAttribute(k, String(v));
  for (const d of ICONS[name]!) {
    const p = document.createElementNS(SVG, "path");
    p.setAttribute("d", d);
    s.append(p);
  }
  return s;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

export const progressLabel = (p: number) => `Uploading ${Math.round(Math.max(0, Math.min(1, p)) * 100)}%`;

function button(label: string, onClick: () => void): HTMLButtonElement {
  const b = el("button", "os-upload-btn", label);
  b.type = "button";
  b.addEventListener("mousedown", (e) => e.preventDefault());
  b.addEventListener("click", onClick);
  return b;
}

function failure(u: Upload): HTMLElement {
  const word = el("span", "os-upload-err");
  word.append(icon("alert", 14), el("span", "os-upload-err-text", u.error ? `Upload failed: ${u.error}` : "Upload failed"));
  return word;
}

function status(u: Upload, p: number, on: UploadActions): HTMLElement {
  const row = el("div", "os-upload-status");
  if (u.status !== "error") {
    row.append(el("span", "os-upload-label", progressLabel(p)));
    return row;
  }
  row.classList.add("is-error");
  row.setAttribute("role", "alert");
  row.append(failure(u), button("Retry", () => on.retry(u.id)), button("Remove", () => on.remove(u.id)));
  return row;
}

function bar(p: number): HTMLElement {
  const track = el("div", "os-upload-bar");
  track.setAttribute("aria-hidden", "true");
  track.append(el("span", "os-upload-fill"));
  track.style.setProperty("--p", String(p));
  return track;
}

function imageBox(u: Upload, p: number, on: UploadActions): HTMLElement {
  const box = el("div", "os-upload-box");
  if (u.w) box.style.width = `${u.w}px`;
  if (u.w && u.h) box.style.aspectRatio = `${u.w} / ${u.h}`;
  if (u.preview) {
    const img = el("img", "os-upload-preview");
    img.src = u.preview;
    img.alt = "";
    img.draggable = false;
    box.append(img);
  }
  box.append(status(u, p, on));
  if (u.status !== "error") box.append(bar(p));
  return box;
}

function fileCard(u: Upload, p: number, on: UploadActions): HTMLElement {
  const card = el("div", "os-upload-card");
  const ic = el("span", "os-upload-icon");
  ic.append(icon("file", 18));
  const text = el("span", "os-upload-text");
  const meta = el("span", "os-upload-meta");
  if (u.status === "error") {
    meta.setAttribute("role", "alert");
    meta.append(failure(u));
  } else meta.append(el("span", "os-upload-label", progressLabel(p)), document.createTextNode(` · ${formatBytes(u.file.size)}`));
  text.append(el("span", "os-upload-name", u.file.name || "Untitled file"), meta);
  card.append(ic, text);
  if (u.status === "error") card.append(button("Retry", () => on.retry(u.id)), button("Remove", () => on.remove(u.id)));
  else card.append(bar(p));
  return card;
}

/** The placeholder for one pending upload: the image's real box (preview dimmed) or a file card, with progress. */
export function uploadWidget(u: Upload, p: number, on: UploadActions): HTMLElement {
  const root = el("div", `os-upload os-upload--${u.kind}`);
  root.contentEditable = "false";
  root.dataset.upload = u.id;
  root.setAttribute("role", "group");
  root.setAttribute("aria-label", u.status === "error" ? `Upload of ${u.file.name} failed` : `Uploading ${u.file.name}`);
  root.append(u.kind === "image" ? imageBox(u, p, on) : fileCard(u, p, on));
  return root;
}

/** Progress updates touch only the existing DOM (no transaction per tick). */
export function paintProgress(root: ParentNode, id: string, p: number): void {
  for (const node of root.querySelectorAll<HTMLElement>(`[data-upload="${id}"]`)) {
    node.querySelector<HTMLElement>(".os-upload-bar")?.style.setProperty("--p", String(p));
    const label = node.querySelector(".os-upload-label");
    if (label) label.textContent = progressLabel(p);
    if (node.classList.contains("os-node")) node.dataset.uploadLabel = progressLabel(p);
  }
}
