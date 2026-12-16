// What static paint needs to know about an embed without the URL parser (embeds.ts loads on the reader's click).
import type { EmbedProvider } from "../schema/types";
import { urlAllowed } from "../schema/url";

export const MAX_URL = 2048;
const CARD_SCHEMES = ["http", "https", "omegastar"];

/** schema.json's `linkCard.url` and `embed.url` rules. A URL that fails gets no href and is never opened. */
export const cardUrlOk = (url: unknown): url is string => typeof url === "string" && url.length <= MAX_URL && urlAllowed(url, CARD_SCHEMES);
export const embedUrlOk = (url: unknown): url is string => typeof url === "string" && url.length <= MAX_URL && urlAllowed(url, ["https"]);

/** A provider's box; its label is in embedLabels.ts (lazy only). */
export interface EmbedBoxInfo {
  id: EmbedProvider;
  /** Height / width of the default frame before the URL is parsed (a Drive folder may differ after). */
  ratio: number;
  /** Players: a thumbnail poster at frame size. Others: a compact row that opens to the frame on click. */
  video: boolean;
}

export const EMBED_PROVIDERS: EmbedBoxInfo[] = [
  { id: "youtube", ratio: 9 / 16, video: true },
  { id: "loom", ratio: 9 / 16, video: true },
  { id: "gdrive", ratio: 9 / 16, video: false },
  { id: "gdocs", ratio: 1.3, video: false },
  { id: "gsheets", ratio: 0.75, video: false },
  { id: "gslides", ratio: 9 / 16 + 0.03, video: false },
  { id: "figma", ratio: 9 / 16, video: false },
  { id: "canvas", ratio: 9 / 16, video: false },
];

export const embedProvider = (id: string | null | undefined): EmbedBoxInfo | undefined => EMBED_PROVIDERS.find((p) => p.id === id);

/** Sent to an embed's frame (Enter on a selected embed) to load it; views need no editor. */
export const EMBED_PLAY = "os-embed-play";
