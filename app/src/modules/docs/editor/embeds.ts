// The embed allow-list: which URLs become an `embed` block, and the exact iframe URL each one gets.
import type { EmbedProvider } from "../schema/types";
import { EMBED_PROVIDERS as BOXES } from "./embedInfo";
import { withLabel, type EmbedProviderInfo } from "./embedLabels";

export interface EmbedTarget {
  provider: EmbedProvider;
  /** The iframe src (always https, on the provider's own embed host). */
  src: string;
  /** The canonical https page URL to store in `embed.url`. */
  href: string;
  /** Height / width of the default frame. */
  ratio: number;
  label: string;
}

export type { EmbedProviderInfo };
export const EMBED_PROVIDERS: EmbedProviderInfo[] = /* @__PURE__ */ BOXES.map(withLabel);
export const embedProvider = (id: string | null | undefined): EmbedProviderInfo | undefined => EMBED_PROVIDERS.find((p) => p.id === id);

const ID = /^[A-Za-z0-9_-]{6,128}$/;

function parse(url: string): URL | null {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && !u.username && !u.password && (u.port === "" || u.port === "443") ? u : null;
  } catch {
    return null;
  }
}

const host = (u: URL) => u.hostname.toLowerCase().replace(/^www\./, "");
const seg = (u: URL) => u.pathname.split("/").filter(Boolean);

/** `t=90`, `t=90s`, `t=1m30s`, `t=1h2m3s` → seconds. */
export function youtubeStart(raw: string | null): number {
  if (!raw) return 0;
  if (/^\d+s?$/.test(raw)) return Number.parseInt(raw, 10);
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(raw);
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : 0;
}

const YOUTUBE_HOSTS = new Set(["youtube.com", "m.youtube.com", "youtube-nocookie.com"]);
/** Paths whose second segment is the video id (`/embed/<id>`, `/shorts/<id>`, ...). */
const YOUTUBE_ID_PATHS = new Set(["embed", "shorts", "live", "v"]);

function youtubeId(u: URL): string | null {
  const h = host(u);
  const s = seg(u);
  if (h === "youtu.be") return s[0] ?? null;
  if (!YOUTUBE_HOSTS.has(h)) return null;
  if (s[0] === "watch") return u.searchParams.get("v");
  return YOUTUBE_ID_PATHS.has(s[0]!) ? (s[1] ?? null) : null;
}

function youtube(u: URL): EmbedTarget | null {
  const id = youtubeId(u);
  if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  const t = youtubeStart(u.searchParams.get("t") ?? u.searchParams.get("start"));
  const start = t > 0 ? `?start=${t}` : "";
  return { provider: "youtube", src: `https://www.youtube-nocookie.com/embed/${id}${start}`, href: u.href, ratio: 9 / 16, label: "YouTube" };
}

function loom(u: URL): EmbedTarget | null {
  const s = seg(u);
  if (host(u) !== "loom.com" || (s[0] !== "share" && s[0] !== "embed") || !s[1] || !/^[0-9a-f]{16,64}$/i.test(s[1])) return null;
  return { provider: "loom", src: `https://www.loom.com/embed/${s[1]}`, href: u.href, ratio: 9 / 16, label: "Loom" };
}

const GOOGLE: Record<string, { provider: EmbedProvider; tail: string; ratio: number; label: string }> = {
  document: { provider: "gdocs", tail: "preview", ratio: 1.3, label: "Google Docs" },
  spreadsheets: { provider: "gsheets", tail: "preview", ratio: 0.75, label: "Google Sheets" },
  presentation: { provider: "gslides", tail: "embed", ratio: 9 / 16 + 0.03, label: "Google Slides" },
};

function drive(u: URL): EmbedTarget | null {
  const s = seg(u);
  const fileId = s[0] === "file" && s[1] === "d" ? s[2] : s[0] === "open" ? u.searchParams.get("id") : null;
  if (fileId && ID.test(fileId)) {
    return { provider: "gdrive", src: `https://drive.google.com/file/d/${fileId}/preview`, href: u.href, ratio: 9 / 16, label: "Google Drive" };
  }
  const folder = s[0] === "drive" && s[s.length - 2] === "folders" ? s[s.length - 1] : null;
  if (!folder || !ID.test(folder)) return null;
  return { provider: "gdrive", src: `https://drive.google.com/embeddedfolderview?id=${folder}#list`, href: u.href, ratio: 0.6, label: "Google Drive" };
}

function google(u: URL): EmbedTarget | null {
  const h = host(u);
  if (h === "drive.google.com") return drive(u);
  return h === "docs.google.com" ? googleDoc(withoutAccount(seg(u)), u) : null;
}

/** `/document/u/1/d/<id>` (a signed-in account index) → `/document/d/<id>`. */
function withoutAccount(s: string[]): string[] {
  if (s[1] === "u" && /^\d+$/.test(s[2] ?? "")) s.splice(1, 2);
  return s;
}

function googleDoc(s: string[], u: URL): EmbedTarget | null {
  const kind = GOOGLE[s[0] ?? ""];
  if (!kind || s[1] !== "d" || !s[2] || !ID.test(s[2])) return null;
  return { provider: kind.provider, src: `https://docs.google.com/${s[0]}/d/${s[2]}/${kind.tail}`, href: u.href, ratio: kind.ratio, label: kind.label };
}

function figma(u: URL): EmbedTarget | null {
  const s = seg(u);
  if (host(u) !== "figma.com" || !["file", "design", "proto", "board", "slides"].includes(s[0] ?? "") || !s[1] || !ID.test(s[1])) return null;
  const clean = `https://www.figma.com/${s.join("/")}${u.search}`;
  return { provider: "figma", src: `https://www.figma.com/embed?embed_host=docs&url=${encodeURIComponent(clean)}`, href: u.href, ratio: 9 / 16, label: "Figma" };
}

const PARSERS = [youtube, loom, google, figma];

/** The embed for an allow-listed URL, or null (then it stays a link or a link card). */
export function parseEmbed(url: string): EmbedTarget | null {
  const raw = url.trim();
  const u = parse(raw);
  if (!u) return null;
  for (const p of PARSERS) {
    const t = p(u);
    if (t) return t;
  }
  return null;
}
