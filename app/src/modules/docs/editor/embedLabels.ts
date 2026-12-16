// Embed provider names, for the lazy embed view and the URL parser only: static paint shows no label.
import type { EmbedProvider } from "../schema/types";
import type { EmbedBoxInfo } from "./embedInfo";

export const EMBED_LABELS: Record<EmbedProvider, string> = {
  youtube: "YouTube",
  loom: "Loom",
  gdrive: "Google Drive",
  gdocs: "Google Docs",
  gsheets: "Google Sheets",
  gslides: "Google Slides",
  figma: "Figma",
  canvas: "Canvas",
};

export interface EmbedProviderInfo extends EmbedBoxInfo {
  label: string;
}

export const withLabel = (b: EmbedBoxInfo): EmbedProviderInfo => ({ ...b, label: EMBED_LABELS[b.id] });
