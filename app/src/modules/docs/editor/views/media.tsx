// Block media: image, file, embed, link card. Editing glue (viewer, resize handles, caption field) comes with the
// live editor's kit (`edit`, impl/features/media/edit.tsx), so static paint never ships it.
import { useState, useSyncExternalStore, type ComponentType, type DOMAttributes, type ReactEventHandler, type ReactNode, type RefObject } from "react";
import { Download, FileIcon, Globe, ImageOff } from "./icons";
import { cls, useKit, type ViewProps } from "./kit";
import { useLookup } from "./cache";
import { useFiles, useFileUrl } from "./files";
import { reservedHeight } from "./reserve";
import { cardUrlOk, EMBED_PLAY, embedProvider, embedUrlOk, type EmbedBoxInfo } from "../embedInfo";
import type { EmbedTarget } from "../embeds";
import type { NodeAttrsMap } from "../../schema/types";
import { urlAllowed } from "../../schema/url";

type P<K extends keyof NodeAttrsMap> = ViewProps<NodeAttrsMap[K]>;
type ImageAttrs = NodeAttrsMap["image"];
type EmbedAttrs = NodeAttrsMap["embed"];

export interface ImageHandlesProps {
  attrs: ImageAttrs;
  frame: RefObject<HTMLDivElement | null>;
  onPreview(width: number | null): void;
  update(a: Partial<ImageAttrs>): void;
}
/** The handles' slot when editable: the editor chunk shows them while selected, hovered or dragging. */
export interface ImageEditProps extends ImageHandlesProps {
  selected: boolean;
  dragging: boolean;
}
/** The caption slot when editable: the figcaption, or the in-place field while editing (editor chunk). */
export interface CaptionProps {
  attrs: ImageAttrs;
  update(a: Partial<ImageAttrs>): void;
}
export interface EmbedHandleProps {
  frame: RefObject<HTMLDivElement | null>;
  onPreview(height: number | null): void;
  update(a: Partial<EmbedAttrs>): void;
}

/** Image and favicon sources we render: https, or same-origin paths (signed proxy URLs); never data:/http:/js. */
export function safeSrc(s: string | null | undefined): string | null {
  if (!s) return null;
  if (s.startsWith("/") && !s.startsWith("//") && !s.startsWith("/\\")) return s;
  return urlAllowed(s, ["https"]) ? s : null;
}

/** Pages load nothing from third parties: same-origin paths as they are, any other URL only through the host's
 * proxy (`fileUrl`, which must return a URL on this server or null). */
export function ownSrc(fileUrl: ((ref: { src: string }) => string | null) | undefined, s: string | null | undefined): string | null {
  const safe = safeSrc(s);
  if (!safe || safe.startsWith("/")) return safe;
  const proxied = safeSrc(fileUrl?.({ src: safe }));
  return proxied === safe ? null : proxied;
}

export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

const httpsOnly = (s: string | null | undefined) => (s && urlAllowed(s, ["https"]) ? s : null);

/** Sizes from the document reach a style only as positive integers (the server's `int()` is the same rule). */
const posInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined);
const ratioOf = (a: ImageAttrs) => {
  const w = posInt(a.naturalWidth);
  const h = posInt(a.naturalHeight);
  return w && h ? { aspectRatio: `${w} / ${h}` } : undefined;
};

/** An external image the host has not proxied (yet): a still box of the stored size, the host name and the
 * original. It is replaced in place when `subscribeFiles` brings the URL; otherwise it is the final state. */
function ImagePending({ src, alt, ratio, open }: { src: string; alt: string | null; ratio?: { aspectRatio: string }; open(e: React.MouseEvent): void }) {
  return (
    <div className="os-image-missing is-pending" role="img" aria-label={alt || `Image from ${hostOf(src)}`} style={ratio}>
      <span className="os-image-host">{hostOf(src)}</span>
      <a href={src} onClick={open} rel="noopener noreferrer nofollow" target="_blank" draggable={false}>Open original</a>
    </div>
  );
}

/** Wide and full images span the column; the others take the dragged, stored or file width. */
function frameStyle(a: ImageAttrs, dragW: number | null) {
  const w = (a.align === "wide" || a.align === "full" ? undefined : (dragW ?? posInt(a.width))) ?? posInt(a.naturalWidth);
  return w ? { width: `${w}px` } : undefined;
}

/** The picture through the host; an external image it has not proxied yet is pending, a failed one unavailable. */
function ImageBody({ attrs, onLoad }: { attrs: ImageAttrs; onLoad?: ReactEventHandler<HTMLImageElement> }) {
  const { services } = useKit();
  const src = httpsOnly(attrs.src);
  const raw = useFileUrl(services, { attachmentId: attrs.attachmentId, blobId: attrs.blobId, src });
  const [broken, setBroken] = useState(false);
  const missing = (
    <div className="os-image-missing" role="img" aria-label={attrs.alt || "Image unavailable"} style={ratioOf(attrs)}>
      <ImageOff size={16} aria-hidden="true" />
      <span>Image unavailable</span>
    </div>
  );
  if (broken) return missing;
  if (raw && raw !== attrs.src) {
    return (
      <img
        src={raw}
        alt={attrs.alt}
        width={posInt(attrs.naturalWidth)}
        height={posInt(attrs.naturalHeight)}
        style={ratioOf(attrs)}
        loading="lazy"
        decoding="async"
        draggable={false}
        onLoad={onLoad}
        onError={() => setBroken(true)}
      />
    );
  }
  if (src && !attrs.attachmentId && !attrs.blobId) return <ImagePending src={src} alt={attrs.alt} ratio={ratioOf(attrs)} open={(e) => (e.preventDefault(), services.openLink?.(src))} />;
  return missing;
}

type FrameProps = {
  attrs: ImageAttrs;
  width?: number | null;
  frame?: RefObject<HTMLDivElement | null>;
  on?: DOMAttributes<HTMLElement>;
  onLoad?: ReactEventHandler<HTMLImageElement>;
  children?: ReactNode;
};

/** The image's frame, as static paint shows it; the live kit's `edit.Image` passes the viewer, a dragged width,
 * the size write-back and the editing chrome. */
export function ImageFrame({ attrs, width = null, frame, on, onLoad, children }: FrameProps) {
  return (
    <div className="os-image-frame" ref={frame} style={frameStyle(attrs, width)} {...on}>
      <ImageBody attrs={attrs} onLoad={onLoad} />
      {children}
    </div>
  );
}

export const figcaption = (attrs: ImageAttrs) => (attrs.caption ? <figcaption>{attrs.caption}</figcaption> : null);

export function ImageView(props: P<"image">) {
  const { Wrapper, edit } = useKit();
  const { attrs, selected } = props;
  return (
    <Wrapper as="figure" className={cls("os-image", selected && "is-selected")} data-align={attrs.align} data-block-id={attrs.blockId ?? undefined}>
      {edit ? <edit.Image {...props} /> : <><ImageFrame attrs={attrs} />{figcaption(attrs)}</>}
    </Wrapper>
  );
}

export function FileView({ attrs, selected, getPos }: P<"file">) {
  const { Wrapper, services, editable, edit } = useKit();
  const url = useFileUrl(services, { attachmentId: attrs.attachmentId, blobId: attrs.blobId }, { download: true });
  const meta = [attrs.mime?.split("/").pop()?.toUpperCase(), formatBytes(attrs.size)].filter(Boolean).join(" · ");
  return (
    <Wrapper className={cls("os-file", selected && "is-selected")} data-block-id={attrs.blockId ?? undefined} {...edit?.viewer(editable, getPos, "a")}>
      <span className="os-file-icon" aria-hidden="true"><FileIcon size={18} /></span>
      <span className="os-file-text">
        <span className="os-file-name">{attrs.name || "Untitled file"}</span>
        {meta ? <span className="os-file-meta">{meta}</span> : null}
      </span>
      {url ? (
        <a className="os-file-action" href={url} download={attrs.name || true} aria-label={`Download ${attrs.name}`} draggable={false}>
          <Download size={16} />
        </a>
      ) : null}
    </Wrapper>
  );
}

/** An embed's load state; static paint is always `poster` (nothing loads until a click). */
export type Loaded = { state: "poster" } | { state: "loading" } | { state: "frame"; target: EmbedTarget } | { state: "refused" };
const POSTER: Loaded = { state: "poster" };

/** The unfurled preview of `url` (cached per URL); `loading` while the host still fetches it. */
export function useUnfurl(url: string | null, on: boolean) {
  const { services } = useKit();
  const key = url && on && services.unfurl ? `unfurl:${url}` : null;
  const entry = useLookup(key, () => services.unfurl!(url!));
  return { value: entry?.state === "done" ? entry.value : null, loading: !!key && (!entry || entry.state === "pending") };
}

/** Rows have no frame box; a dragged or stored height wins, else the loaded target's or provider's ratio. */
function frameStyleOf(row: boolean, h: number | null | undefined, st: Loaded, info: EmbedBoxInfo | undefined) {
  if (row) return undefined;
  const ratio = st.state === "frame" ? st.target.ratio : (info?.ratio ?? 9 / 16);
  return h ? { height: `${h}px` } : { paddingBottom: `${(ratio * 100).toFixed(3)}%` };
}

/** Documents, sheets and designs show as a row until they load; players and refused URLs fill the frame. */
const isRow = (info: EmbedBoxInfo | undefined, url: string | null, st: Loaded) => !!info && !info.video && !!url && (st.state === "poster" || st.state === "loading");

/** An embed's box in a load state, for the shell (always `poster`) and the full view alike, so the box first paint
 * reserves is the one the full view paints. */
export function embedBox(attrs: EmbedAttrs, st: Loaded, dragH: number | null) {
  const info = embedProvider(attrs.provider);
  const url = embedUrlOk(attrs.url) ? attrs.url : null;
  const row = isRow(info, url, st);
  return { info, url, row, style: frameStyleOf(row, dragH ?? attrs.height, st, info) };
}

type EmbedBoxProps = { attrs: EmbedAttrs; selected: boolean; box: ReturnType<typeof embedBox>; frame?: RefObject<HTMLDivElement | null>; children?: ReactNode; foot?: ReactNode };

/** The outer element, frame box and foot (a player's, of fixed height), one component for the shell and the full
 * view (views/embed.tsx), so both paint the same box. */
export function EmbedBox({ attrs, selected, box, frame, children, foot }: EmbedBoxProps) {
  const { Wrapper } = useKit();
  return (
    <Wrapper className={cls("os-embed", box.row && "is-row", selected && "is-selected")} data-provider={attrs.provider ?? undefined} data-block-id={attrs.blockId ?? undefined}>
      <div className="os-embed-frame" style={box.style} ref={frame}>
        {children}
      </div>
      {box.url && !box.row ? <div className="os-embed-foot">{foot}</div> : null}
    </Wrapper>
  );
}

/** First paint until views/embed.tsx arrives: the same box around an empty frame and foot; a row's empty
 * `.os-embed-row` has the row's fixed height. Nothing is shown that could not work yet. */
export function EmbedShell({ attrs, selected }: P<"embed">) {
  const box = embedBox(attrs, POSTER, null);
  return (
    <EmbedBox attrs={attrs} selected={selected} box={box}>
      {box.row ? <div className="os-embed-row" /> : null}
    </EmbedBox>
  );
}

/** What views/embed.tsx takes from the static views, handed over on load: a module it imported itself would be
 * shared with first paint, and the bundler would split the static chunk around it. */
const embedParts = () => ({ useKit, useFiles, useUnfurl, ownSrc, hostOf, embedBox, EmbedBox, EMBED_PLAY });
export type EmbedParts = ReturnType<typeof embedParts>;

type EmbedFullView = ComponentType<P<"embed">>;
let embedFull: EmbedFullView | undefined;
let embedLoading: Promise<unknown> | undefined;
const embedWaiting = new Set<() => void>();

function provideEmbedView(View: EmbedFullView): void {
  embedFull = View;
  embedWaiting.forEach((f) => f());
}

/** Loads the embed internals once (again after a failed load); then every shell, static or live, re-renders full. */
export function loadEmbedView(): Promise<unknown> {
  embedLoading ??= import("./embed").then((m) => provideEmbedView(m.default(embedParts())), () => (embedLoading = undefined));
  return embedLoading;
}

function waitForEmbed(f: () => void) {
  embedWaiting.add(f);
  void loadEmbedView();
  return () => void embedWaiting.delete(f);
}
const loadedEmbed = () => embedFull;

/** Static paint and the live editor's node view alike: the shell until the internals load, then the full view. */
export function EmbedView(props: P<"embed">) {
  const Full = useSyncExternalStore(waitForEmbed, loadedEmbed, loadedEmbed);
  // oxlint-disable-next-line react/static-components -- a lazily loaded component, loaded once
  return Full ? <Full {...props} /> : <EmbedShell {...props} />;
}

// Started as static paint starts (not on first render), so the editor, mounting later, finds them loaded.
void loadEmbedView();

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

export interface ImageSize {
  width: number;
  height: number;
}
export type CardVariant = "banner" | "thumb" | "text";

/** The web-card rule: a banner needs a wide (≥ 1.6:1), real (≥ 400 px) image; under 48 px is an icon. */
export function cardVariant(hasImage: boolean, size: ImageSize | null): CardVariant {
  if (!hasImage) return "text";
  if (size === null) return "thumb";
  if (size.width < 48 || size.height < 48) return "text";
  return size.width >= 400 && size.width / size.height >= 1.6 ? "banner" : "thumb";
}

/** Width ÷ height of the banner box: og:image's 1.91 by default, clamped to 1.75–2.4. */
export const bannerRatio = (size: ImageSize | null): number => (size ? Math.min(2.4, Math.max(1.75, size.width / size.height)) : 1.91);

function Favicon({ src }: { src: string | null }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) return <Globe size={14} aria-hidden="true" />;
  return (
    <span className="os-linkcard-favicon" aria-hidden="true">
      <img src={src} alt="" width={14} height={14} decoding="async" draggable={false} onError={() => setFailed(true)} />
    </span>
  );
}

function CardImage({ src, onSize, onFail }: { src: string; onSize(s: ImageSize): void; onFail(): void }) {
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      draggable={false}
      onLoad={(e) => e.currentTarget.naturalWidth > 0 && onSize({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
      onError={onFail}
    />
  );
}

/** Keeps the card's last height while its preview reloads, so the page does not jump (the live kit remembers it). */
function useCardReserve(url: string | null, loading: boolean, variant: string) {
  const { edit } = useKit();
  const key = url ? `card:${url}` : "";
  const reserved = loading && key ? reservedHeight(key) : undefined;
  return { card: edit?.remember(key, variant !== "loading"), style: reserved ? { minHeight: `${reserved}px` } : undefined };
}

export function LinkCardView({ attrs, selected }: P<"linkCard">) {
  const { Wrapper, services, editable } = useKit();
  const url = cardUrlOk(attrs.url) ? attrs.url : null;
  const { value: p, loading } = useUnfurl(url, true);
  const [failed, setFailed] = useState(false);
  const [natural, setNatural] = useState<ImageSize | null>(null);
  const own = (x: string | null | undefined) => ownSrc(services.fileUrl && ((r) => services.fileUrl!(r)), x);
  const [ownImage, ownFavicon] = useFiles(services, () => [own(p?.image), own(p?.favicon)].join("\n")).split("\n");
  const image = failed ? null : ownImage;
  const size = p?.imageWidth && p.imageHeight ? { width: p.imageWidth, height: p.imageHeight } : natural;
  const variant = loading ? "loading" : cardVariant(!!image, size);
  const { card, style } = useCardReserve(url, loading, variant);
  const open = (e: React.MouseEvent) => {
    e.preventDefault();
    if (url && (!editable || e.metaKey || e.ctrlKey)) services.openLink?.(url);
  };
  const media = () => {
    const picture = image ? <CardImage src={image} onFail={() => setFailed(true)} onSize={(s) => setNatural((x) => x ?? s)} /> : null;
    if (variant === "banner") return <span className="os-linkcard-banner" style={{ paddingBottom: `${(100 / bannerRatio(size)).toFixed(3)}%` }}>{picture}</span>;
    return variant === "thumb" || variant === "loading" ? <span className="os-linkcard-thumb">{picture}</span> : null;
  };
  const text = () => {
    const domain = url ? hostOf(url) : "";
    const site = p?.site && p.site.toLowerCase() !== domain.toLowerCase() ? p.site : null;
    return (
      <span className="os-linkcard-text">
        <span className="os-linkcard-site">
          <Favicon src={ownFavicon!} />
          <span className="os-linkcard-domain">{site ? <><b>{site}</b> · {domain}</> : <b>{domain}</b>}</span>
        </span>
        <span className="os-linkcard-title">{p?.title || attrs.url || "Link"}</span>
        {p?.description ? <span className="os-linkcard-desc">{p.description}</span> : null}
        {loading ? <span className="os-linkcard-desc">Loading preview…</span> : null}
      </span>
    );
  };
  return (
    <Wrapper className={cls("os-linkcard", selected && "is-selected")} data-variant={variant} data-block-id={attrs.blockId ?? undefined}>
      <a ref={card} href={url ?? undefined} onClick={open} draggable={false} rel="noopener noreferrer nofollow" target="_blank" aria-busy={loading || undefined} style={style}>
        {media()}
        {text()}
      </a>
    </Wrapper>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
