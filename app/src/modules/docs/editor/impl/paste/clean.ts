// Pasted HTML → plain semantic markup our schema parses, including Docs blocks.
// Word, Google Docs, Slack, Confluence and web pages: styles become tags, flat lists become nested lists,
// Confluence macros become our panels/expands/status/tasks, and every attribute we do not parse is dropped.
import { htmlTrim, linkAllowed, urlAllowed } from "../../../schema/url";
import { hold, newBatch } from "./held";
import { chosenOption, isNotText } from "./lazy";

/** Containers whose words are the page's text (a form around an article, a button's label): only the tag goes. */
const UNWRAP_TAGS = new Set(["form", "button", "label", "fieldset"]);
const DATA_KEEP = ["data-color", "data-type", "data-kind", "data-text", "data-tone", "data-title", "data-checked", "data-src", "data-alt", "data-caption", "data-language", "data-background", "data-emoji"];
const KEEP_ATTRS: Record<string, string[]> = {
  a: ["href"],
  ol: ["start", "type"],
  td: ["colspan", "rowspan"],
  th: ["colspan", "rowspan"],
  code: ["class"],
  pre: ["data-language"],
};

const styleOf = (el: Element) => (el.getAttribute("style") ?? "").toLowerCase();

function unwrap(el: Element): void {
  const parent = el.parentNode;
  if (!parent) return;
  while (el.firstChild) parent.insertBefore(el.firstChild, el);
  parent.removeChild(el);
}

function wrapChildren(el: Element, tag: string): void {
  const wrapper = el.ownerDocument.createElement(tag);
  while (el.firstChild) wrapper.appendChild(el.firstChild);
  el.appendChild(wrapper);
}

function rename(el: Element, tag: string): Element {
  const next = el.ownerDocument.createElement(tag);
  for (const a of Array.from(el.attributes)) next.setAttribute(a.name, a.value);
  while (el.firstChild) next.appendChild(el.firstChild);
  el.replaceWith(next);
  return next;
}

const STYLE_TAGS: [RegExp, string][] = [
  [/font-weight\s*:\s*(bold|[6-9]00)/, "strong"],
  [/font-style\s*:\s*italic/, "em"],
  [/text-decoration[^;]*line-through/, "s"],
  [/vertical-align\s*:\s*sub/, "sub"],
  [/vertical-align\s*:\s*super/, "sup"],
];

const TOKEN_HUES: [number, string][] = [[0, "red"], [25, "orange"], [50, "yellow"], [130, "green"], [175, "teal"], [215, "blue"], [270, "purple"], [325, "pink"], [360, "red"]];

/** Nearest content colour token for a CSS colour, or null for greys/black/white (default text colours). */
export function colorToken(css: string): string | null {
  const rgb = parseRgb(css);
  const deg = rgb ? saturatedHue(rgb) : null;
  if (deg === null) return null;
  return TOKEN_HUES.reduce((best, cur) => (Math.abs(cur[0] - deg) < Math.abs(best[0] - deg) ? cur : best))[1];
}

/** `rgb(..)`/`rgba(..)` or `#rgb`/`#rrggbb` → [r, g, b] in 0–255; null when there is neither. */
function parseRgb(css: string): number[] | null {
  const m = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(css);
  if (m) return [m[1], m[2], m[3]].map(Number);
  const hex = /#([0-9a-f]{6}|[0-9a-f]{3})\b/i.exec(css);
  if (!hex) return null;
  const h = hex[1]!.length === 3 ? hex[1]!.replace(/./g, (c) => c + c) : hex[1];
  return [0, 2, 4].map((i) => Number.parseInt(h!.slice(i, i + 2), 16));
}

/** Hue in degrees, or null for a colour too unsaturated to be one (greys, black, white). */
function saturatedHue(rgb: number[]): number | null {
  const [r, g, b] = rgb.map((v) => v / 255);
  const max = Math.max(r!, g!, b!);
  const min = Math.min(r!, g!, b!);
  const d = max - min;
  const light = (max + min) / 2;
  if (d < 0.05 || d / (1 - Math.abs(2 * light - 1) || 1) < 0.25) return null;
  const hue = max === r ? ((g! - b!) / d + 6) % 6 : max === g ? (b! - r!) / d + 2 : (r! - g!) / d + 4;
  return hue * 60;
}

function colorFormatting(el: Element, style: string): void {
  const fg = /(?:^|;)\s*color\s*:\s*([^;]+)/.exec(style)?.[1];
  const bg = /background(?:-color)?\s*:\s*([^;]+)/.exec(style)?.[1];
  const fgToken = fg ? colorToken(fg) : null;
  const bgToken = bg ? colorToken(bg) : null;
  if (fgToken) {
    wrapChildren(el, "span");
    el.firstElementChild?.setAttribute("data-type", "textColor");
    el.firstElementChild?.setAttribute("data-color", fgToken);
  }
  if (bgToken && !el.closest("td, th")) {
    wrapChildren(el, "mark");
    el.firstElementChild?.setAttribute("data-color", bgToken);
  }
}

function styleFormatting(el: Element): void {
  const style = styleOf(el);
  if (!style) return;
  const tag = el.nodeName.toLowerCase();
  if (isNormalWeight(tag, style)) return unwrap(el);
  if (tag === "span" || tag === "font") spanFormatting(el, style);
}

/** A bold tag styled back to normal weight (Google Docs wraps the whole paste in one): not bold at all. */
const isNormalWeight = (tag: string, style: string) => (tag === "b" || tag === "strong") && /font-weight\s*:\s*(normal|400)/.test(style);

/** A styled span or font: its styles become tags (bold, italic, colour, underline, code). */
function spanFormatting(el: Element, style: string): void {
  for (const [re, wrap] of STYLE_TAGS) if (re.test(style)) wrapChildren(el, wrap);
  colorFormatting(el, style);
  if (/text-decoration[^;]*underline/.test(style) && !el.closest("a")) wrapChildren(el, "u");
  if (/font-family\s*:[^;]*(mono|courier|consolas|menlo)/.test(style) && !el.closest("pre, code")) wrapChildren(el, "code");
}

interface FlatItem {
  level: number;
  ordered: boolean;
  element: Element;
}

function wordListInfo(el: Element): { level: number; ordered: boolean } | null {
  if (el.nodeName.toLowerCase() !== "p") return null;
  const match = /mso-list:\s*l\d+\s+level(\d+)/i.exec(el.getAttribute("style") ?? "");
  if (!match) return null;
  const marker = el.querySelector('[style*="mso-list:Ignore" i], [style*="mso-list: Ignore" i]');
  const ordered = /^(\(?[0-9a-z]{1,4}[.)])$/i.test((marker?.textContent ?? "").trim());
  marker?.remove();
  return { level: Number.parseInt(match[1]!, 10) || 1, ordered };
}

function itemLi(doc: Document, item: FlatItem): Element {
  const li = doc.createElement("li");
  if (item.element.nodeName.toLowerCase() === "li") {
    while (item.element.firstChild) li.appendChild(item.element.firstChild);
    return li;
  }
  const p = doc.createElement("p");
  while (item.element.firstChild) p.appendChild(item.element.firstChild);
  li.appendChild(p);
  return li;
}

function buildNested(doc: Document, items: FlatItem[]): Element {
  const root = doc.createElement(items[0]!.ordered ? "ol" : "ul");
  const stack: { level: number; list: Element }[] = [{ level: items[0]!.level, list: root }];
  for (const item of items) {
    let top = stack[stack.length - 1];
    while (item.level > top!.level) {
      const parentLi = top!.list.lastElementChild ?? top!.list.appendChild(doc.createElement("li"));
      const nested = doc.createElement(item.ordered ? "ol" : "ul");
      parentLi.appendChild(nested);
      top = { level: top!.level + 1, list: nested };
      stack.push(top);
    }
    while (item.level < top!.level && stack.length > 1) {
      stack.pop();
      top = stack[stack.length - 1];
    }
    top!.list.appendChild(itemLi(doc, item));
  }
  return root;
}

function rebuildWordLists(body: HTMLElement): void {
  const doc = body.ownerDocument;
  let run: FlatItem[] = [];
  const flush = () => {
    if (!run.length) return;
    run[0]!.element.parentNode?.insertBefore(buildNested(doc, run), run[0]!.element);
    for (const item of run) item.element.remove();
    run = [];
  };
  for (const p of Array.from(body.querySelectorAll("p"))) {
    const info = wordListInfo(p);
    if (!info) {
      flush();
      continue;
    }
    if (run.length && run[run.length - 1]!.element.nextElementSibling !== p) flush();
    run.push({ level: info.level, ordered: info.ordered, element: p });
  }
  flush();
}

function listLevel(el: Element): number | null {
  const aria = el.getAttribute("aria-level");
  if (aria !== null && /^\d+$/.test(aria)) return Number.parseInt(aria, 10);
  const indent = el.getAttribute("data-indent") ?? el.getAttribute("data-stringify-indent");
  if (indent !== null && /^\d+$/.test(indent)) return Number.parseInt(indent, 10) + 1;
  const margin = /margin-left\s*:\s*([\d.]+)(pt|px)/i.exec(el.getAttribute("style") ?? "");
  if (!margin) return null;
  const px = Number.parseFloat(margin[1]!) * (margin[2]!.toLowerCase() === "pt" ? 4 / 3 : 1);
  return Math.max(1, Math.round(px / 48) + 1);
}

function siblingLists(first: Element): Element[] {
  const group = [first];
  let next = first.nextElementSibling;
  while (next && (next.nodeName === "UL" || next.nodeName === "OL")) {
    group.push(next);
    next = next.nextElementSibling;
  }
  return group;
}

function flatItems(group: Element[]): { items: FlatItem[]; rebuild: boolean } {
  const items: FlatItem[] = [];
  let leveled = false;
  let nested = false;
  for (const list of group) {
    const base = listLevel(list);
    for (const li of Array.from(list.children)) {
      if (li.nodeName !== "LI") continue;
      if (li.querySelector("ul, ol")) nested = true;
      const level = listLevel(li) ?? base ?? 1;
      if (level > 1) leveled = true;
      items.push({ level, ordered: list.nodeName === "OL", element: li });
    }
  }
  return { items, rebuild: leveled && !nested && items.length > 0 };
}

function rebuildFlatLists(body: HTMLElement): void {
  const lists = Array.from(body.querySelectorAll("ul, ol")).filter((l) => !l.parentElement?.closest("ul, ol"));
  const visited = new Set<Element>();
  for (const first of lists) {
    if (visited.has(first)) continue;
    const group = siblingLists(first);
    group.forEach((l) => visited.add(l));
    const { items, rebuild } = flatItems(group);
    if (!rebuild) continue;
    first.parentNode?.insertBefore(buildNested(body.ownerDocument, items), first);
    group.forEach((l) => l.remove());
  }
}

const CONFLUENCE_PANELS: [string, string][] = [
  ["confluence-information-macro-information", "info"],
  ["confluence-information-macro-note", "note"],
  ["confluence-information-macro-tip", "tip"],
  ["confluence-information-macro-warning", "warning"],
];
const PANEL_KINDS = ["info", "note", "tip", "warning", "error", "success"];

function panelKind(el: Element): string {
  const typed = (el.getAttribute("data-panel-type") ?? "").toLowerCase();
  if (PANEL_KINDS.includes(typed)) return typed;
  return CONFLUENCE_PANELS.find(([c]) => el.classList.contains(c))?.[1] ?? "note";
}

function confluencePanels(body: HTMLElement): void {
  for (const el of Array.from(body.querySelectorAll(".confluence-information-macro, .panel, [data-panel-type]"))) {
    if (el.getAttribute("data-type") === "panel") continue;
    const kind = panelKind(el);
    const content = el.querySelector(".confluence-information-macro-body, .panelContent, [data-panel-content]") ?? el;
    const panel = el.ownerDocument.createElement("div");
    panel.setAttribute("data-type", "panel");
    panel.setAttribute("data-kind", kind);
    while (content.firstChild) panel.appendChild(content.firstChild);
    el.replaceWith(panel);
  }
}

function confluenceExpands(body: HTMLElement): void {
  for (const el of Array.from(body.querySelectorAll(".expand-container"))) {
    const title = el.querySelector(".expand-control-text")?.textContent?.trim() ?? "";
    const content = el.querySelector(".expand-content") ?? el;
    const expand = el.ownerDocument.createElement("div");
    expand.setAttribute("data-type", "expand");
    expand.setAttribute("data-title", title);
    while (content.firstChild) expand.appendChild(content.firstChild);
    if (!expand.firstElementChild) expand.appendChild(el.ownerDocument.createElement("p"));
    el.replaceWith(expand);
  }
}

const LOZENGE_TONES: [RegExp, string][] = [
  [/success|green/, "success"],
  [/error|removed|red/, "error"],
  [/current|inprogress|blue/, "info"],
  [/moved|yellow|warning/, "warning"],
  [/new|purple/, "discovery"],
];

function confluenceStatus(body: HTMLElement): void {
  for (const el of Array.from(body.querySelectorAll(".status-macro, .aui-lozenge"))) {
    const cls = el.className.toLowerCase();
    const span = el.ownerDocument.createElement("span");
    span.setAttribute("data-type", "status");
    span.setAttribute("data-text", (el.textContent ?? "").trim().slice(0, 64));
    span.setAttribute("data-tone", LOZENGE_TONES.find(([re]) => re.test(cls))?.[1] ?? "neutral");
    el.replaceWith(span);
  }
}

function confluenceTasks(body: HTMLElement): void {
  for (const ul of Array.from(body.querySelectorAll("ul.inline-task-list"))) {
    ul.setAttribute("data-type", "taskList");
    for (const li of Array.from(ul.children)) {
      li.setAttribute("data-type", "taskItem");
      li.setAttribute("data-checked", String(li.classList.contains("checked")));
    }
  }
  const checkboxLists = Array.from(body.querySelectorAll("ul")).filter(
    (ul) => ul.classList.contains("contains-task-list") || Array.from(ul.children).some((li) => li.querySelector(":scope > input[type=checkbox], :scope > p > input[type=checkbox]")),
  );
  for (const ul of checkboxLists) {
    ul.setAttribute("data-type", "taskList");
    for (const li of Array.from(ul.children)) {
      const box = li.querySelector(":scope > input[type=checkbox], :scope > p > input[type=checkbox]");
      li.setAttribute("data-type", "taskItem");
      li.setAttribute("data-checked", String(!!box && (box as HTMLInputElement).hasAttribute("checked")));
      box?.remove();
    }
  }
}

function codeLanguages(body: HTMLElement): void {
  for (const pre of Array.from(body.querySelectorAll("pre"))) {
    const brush = /brush:\s*([a-z0-9+#-]+)/i.exec(pre.getAttribute("data-syntaxhighlighter-params") ?? pre.className);
    const code = pre.querySelector("code");
    const lang = brush?.[1] ?? /(?:^|\s)(?:language|lang)-([A-Za-z0-9_+#.-]+)/.exec(code?.className ?? pre.className)?.[1];
    if (lang) pre.setAttribute("data-language", lang.toLowerCase());
    if (code) code.className = lang ? `language-${lang.toLowerCase()}` : "";
  }
}

const isBlank = (el: Element) => !el.textContent?.trim() && !el.querySelector("figure, img");

/** An image inside a paragraph (Word, Google Docs) moves out between its two halves; empty halves go. */
function hoist(fig: Element): void {
  const p = fig.closest("p");
  if (!p?.lastChild) return;
  const range = p.ownerDocument.createRange();
  range.setStartAfter(fig);
  range.setEndAfter(p.lastChild);
  const tail = p.ownerDocument.createElement("p");
  tail.append(range.extractContents());
  p.after(fig, tail);
  for (const el of [p, tail]) if (isBlank(el)) el.remove();
}

function images(body: HTMLElement, trim: Trim): void {
  for (const img of Array.from(body.querySelectorAll("img"))) {
    const src = trim(img.getAttribute("src") ?? "");
    const emoji = img.getAttribute("data-stringify-emoji") ?? (img.classList.contains("emoji") ? img.getAttribute("alt") : null);
    if (emoji) {
      img.replaceWith(img.ownerDocument.createTextNode(img.getAttribute("alt") ?? emoji));
      continue;
    }
    const ok = urlAllowed(src, ["https"]);
    const fig = img.ownerDocument.createElement("figure");
    fig.setAttribute("data-type", "image");
    if (ok) fig.setAttribute("data-src", src);
    fig.setAttribute("data-alt", ok ? (img.getAttribute("alt") ?? "") : hold(src));
    img.replaceWith(fig);
    hoist(fig);
  }
}

function cellBackgrounds(body: HTMLElement): void {
  for (const cell of Array.from(body.querySelectorAll("td, th"))) {
    const bg = /background(?:-color)?\s*:\s*([^;]+)/i.exec(cell.getAttribute("style") ?? "")?.[1] ?? cell.getAttribute("bgcolor");
    const token = bg ? colorToken(bg) : null;
    if (token && !cell.hasAttribute("data-background")) cell.setAttribute("data-background", token);
  }
}

function stripAttributes(el: Element, trim: Trim): void {
  const tag = el.nodeName.toLowerCase();
  const keep = KEEP_ATTRS[tag] ?? [];
  for (const attr of Array.from(el.attributes)) {
    if (keep.includes(attr.name) || DATA_KEEP.includes(attr.name)) continue;
    el.removeAttribute(attr.name);
  }
  const href = el.getAttribute("href");
  if (tag === "a" && href !== null) {
    if (linkAllowed(trim(href))) el.setAttribute("href", trim(href));
    else el.removeAttribute("href");
  }
}

function dropNoise(doc: Document, body: HTMLElement): void {
  const walker = doc.createTreeWalker(body, 128);
  const comments: Node[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) comments.push(n);
  comments.forEach((n) => n.parentNode?.removeChild(n));
  for (const el of Array.from(body.querySelectorAll("*"))) noise(el);
}

const asText = (el: Element, text: string) => el.replaceWith(el.ownerDocument.createTextNode(text));

/** What a reader saw of a form control, as plain text (never parsed): a field's text, a list's chosen option. */
function noise(el: Element): void {
  const tag = el.nodeName.toLowerCase();
  if (isNotText(el)) return el.remove();
  if (UNWRAP_TAGS.has(tag)) return unwrap(el);
  if (tag === "textarea" || tag === "option") return asText(el, el.textContent ?? "");
  if (tag === "select") asText(el, chosenOption(el));
}

function wordHeadings(body: HTMLElement): void {
  for (const p of Array.from(body.querySelectorAll("p.MsoTitle, p.MsoSubtitle"))) rename(p, p.classList.contains("MsoTitle") ? "h1" : "h2");
}

type Trim = (s: string) => string;

/** Normalize pasted HTML (pure DOM work on a detached document); returns the cleaned body HTML. `trim`: what the
 * reader trims around a URL before checking it (ASCII whitespace + U+00A0, for HTML and Markdown alike). */
export function cleanPastedHtml(html: string, trim: Trim = htmlTrim): string {
  if (typeof DOMParser === "undefined") return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const body = doc.body;
  newBatch();
  confluenceTasks(body);
  dropNoise(doc, body);
  wordHeadings(body);
  rebuildWordLists(body);
  rebuildFlatLists(body);
  confluencePanels(body);
  confluenceExpands(body);
  confluenceStatus(body);
  codeLanguages(body);
  cellBackgrounds(body);
  images(body, trim);
  for (const el of Array.from(body.querySelectorAll("*"))) styleFormatting(el);
  for (const el of Array.from(body.querySelectorAll("span, font"))) if (!el.hasAttribute("data-type")) unwrap(el);
  for (const el of Array.from(body.querySelectorAll("*"))) stripAttributes(el, trim);
  for (const a of Array.from(body.querySelectorAll("a:not([href])"))) unwrap(a);
  return body.innerHTML;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
