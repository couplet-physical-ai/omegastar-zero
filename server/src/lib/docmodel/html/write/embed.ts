// Embeds, click-to-load and never an iframe (the editor's `EmbedView` before a click). Players keep the frame-size
// poster and the foot; documents, sheets and designs are a compact row. Label and ratio come from the provider.
import type { Node } from "../../model.ts";
import { site } from "../../urls.ts";
import { docUrlOk, int, u64Str } from "./mod.ts";
import type { W } from "./mod.ts";

/** The editor's `embedInfo.ts`: provider, label, frame height / width, player (`video`). */
const EMBEDS: readonly (readonly [string, string, number, boolean])[] = [
  ["youtube", "YouTube", 9.0 / 16.0, true],
  ["loom", "Loom", 9.0 / 16.0, true],
  ["gdrive", "Google Drive", 9.0 / 16.0, false],
  ["gdocs", "Google Docs", 1.3, false],
  ["gsheets", "Google Sheets", 0.75, false],
  ["gslides", "Google Slides", 9.0 / 16.0 + 0.03, false],
  ["figma", "Figma", 9.0 / 16.0, false],
  ["canvas", "Omega Star canvas", 9.0 / 16.0, false],
];

interface Info {
  label: string;
  ratio: number;
  video: boolean;
}

function info(provider: string | undefined): Info | undefined {
  const hit = EMBEDS.find(([p]) => p === provider);
  if (hit === undefined) return undefined;
  return { label: hit[1], ratio: hit[2], video: hit[3] };
}

/** `div.os-embed[data-provider] > div.os-embed-frame > (row | poster)`, plus the foot for players. */
export function embed(w: W, n: Node): void {
  const provider = n.attrStr("provider");
  const inf = info(provider);
  const url = n.attrStr("url");
  const row = inf !== undefined && url !== undefined && !inf.video ? ([inf, url] as const) : undefined;
  w.view("div", n, "div", row !== undefined ? "os-embed is-row" : "os-embed");
  w.attrOpt("data-provider", provider);
  w.blockId(n);
  w.dataAttrs(n, ["provider", "url"]);
  w.raw('><div class="os-embed-frame"');
  if (row !== undefined) {
    w.raw(">");
    rowBody(w, row[0].label, row[1]);
    return;
  }
  w.attr("style", frameStyle(n, inf));
  w.raw(">");
  poster(w, inf?.label, url);
  w.raw("</div>");
  if (url !== undefined) {
    foot(w, inf?.label ?? "Embed", url);
  }
  w.endView("div", "div");
}

/** A stored height wins, else the provider's ratio as `padding-bottom`. */
function frameStyle(n: Node, inf: Info | undefined): string {
  const h = int(n, "height");
  if (h !== undefined) return `height:${u64Str(h)}px`;
  return `padding-bottom:${((inf?.ratio ?? 9.0 / 16.0) * 100.0).toFixed(3)}%`;
}

/**
 * `div.os-embed-row > span.os-embed-row-glyph + span.os-embed-poster-text(b label, span host) +
 * a.os-embed-row-open[href] "Open" + button.os-embed-play "Load"`; closes the frame and the view.
 */
function rowBody(w: W, label: string, url: string): void {
  w.raw('<div class="os-embed-row"><span class="os-embed-row-glyph" aria-hidden="true"></span>');
  w.raw('<span class="os-embed-poster-text"><b>');
  w.text(label);
  w.raw("</b><span>");
  w.text(site(url));
  w.raw('</span></span><a class="os-embed-row-open"');
  if (docUrlOk("embed", "url", url)) {
    w.attr("href", url);
  }
  w.raw('>Open</a><button type="button" class="os-embed-play"');
  w.attr("aria-label", `Load ${label}`);
  w.raw(">Load</button></div></div>");
  w.endView("div", "div");
}

/** `div.os-embed-poster > button.os-embed-play[aria-label=Load <label>] > glyph + text (label, host)`. */
function poster(w: W, label: string | undefined, url: string | undefined): void {
  if (label === undefined) {
    w.raw(
      '<div class="os-embed-poster"><span class="os-embed-poster-text">This embed is not supported</span></div>',
    );
    return;
  }
  w.raw('<div class="os-embed-poster"><button type="button" class="os-embed-play"');
  w.attr("aria-label", `Load ${label}`);
  w.raw(
    '><span class="os-embed-play-glyph" aria-hidden="true"></span><span class="os-embed-poster-text"><b>',
  );
  w.text(label);
  w.raw("</b><span>");
  w.text(url === undefined ? "" : site(url));
  w.raw("</span></span></button></div>");
}

function foot(w: W, label: string, url: string): void {
  w.raw('<div class="os-embed-foot"><span class="os-embed-label">');
  w.text(label);
  w.raw("</span><a");
  if (docUrlOk("embed", "url", url)) {
    w.attr("href", url);
  }
  w.raw(">Open </a></div>");
}
