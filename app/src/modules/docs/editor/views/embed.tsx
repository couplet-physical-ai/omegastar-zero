// Embed internals, a lazy chunk: poster or row, click-to-load player, title and thumbnail, resize handle. Until it
// arrives, views/media.tsx paints the same box (EmbedShell), so the page never moves when it does.
import { Suspense, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { ExternalLink, FileIcon, Play } from "lucide-react";
import type { ViewProps } from "./kit";
import type { EmbedParts, Loaded } from "./media";
import { withLabel, type EmbedProviderInfo } from "../embedLabels";
import type { EmbedTarget } from "../embeds";
import type { NodeAttrsMap } from "../../schema/types";
import "../styles/embed.css";

/** The static views' helpers, handed over by `loadEmbedView` before any of these components renders. */
let K: EmbedParts;
const cls = (...xs: (string | false | undefined | null)[]) => xs.filter(Boolean).join(" ");

/** Click-to-load: nothing third-party loads with the page. The URL parser (embeds.ts) and the iframe come on click
 * or Enter, once; an URL the allow-list refuses shows a notice instead. */
function usePlay(frame: RefObject<HTMLDivElement | null>, url: string | null, st: Loaded, setSt: Dispatch<SetStateAction<Loaded>>) {
  const play = useRef(() => {});
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  play.current = () => {
    if (st.state !== "poster" || !url) return;
    setSt({ state: "loading" });
    void import("../embeds").then((m) => {
      const target = m.parseEmbed(url);
      setSt(target ? { state: "frame", target } : { state: "refused" });
    });
  };
  useEffect(() => {
    const el = frame.current;
    const go = () => play.current();
    el?.addEventListener(K.EMBED_PLAY, go);
    return () => el?.removeEventListener(K.EMBED_PLAY, go);
  }, [frame]);
  return () => play.current();
}

type PosterProps = { info: EmbedProviderInfo | undefined; title: string | null; url: string | null; thumb?: string | null; onPlay(): void };

/** A player's poster fills the frame box (no shift when its thumbnail arrives): thumbnail, scrim, play, title. */
const URLISH = /^(https?:\/\/|www\.)\S+$/i;
const TAIL = 16;

/** One line; a URL is cut in the middle, so its host and its end both stay readable (the text is still whole). */
function Clip({ text }: { text: string }) {
  if (text.length <= TAIL * 2 || !URLISH.test(text)) return text;
  const at = text.length - TAIL;
  return (
    <span className="os-clip">
      <span>{text.slice(0, at)}</span>
      <span>{text.slice(at)}</span>
    </span>
  );
}

function EmbedPoster({ info, title, url, thumb, onPlay }: PosterProps) {
  const [broken, setBroken] = useState(false);
  if (!info || !url) return <div className="os-embed-poster"><span className="os-embed-poster-text">This embed is not supported</span></div>;
  const shown = thumb && !broken ? thumb : null;
  return (
    <div className={cls("os-embed-poster", shown && "has-thumb")}>
      {shown ? <img className="os-embed-thumb" src={shown} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setBroken(true)} /> : null}
      <button type="button" className="os-embed-play" onClick={onPlay} aria-label={`Load ${info.label}${title ? `: ${title}` : ""}`}>
        <span className="os-embed-play-glyph" aria-hidden="true"><Play size={18} /></span>
        <span className="os-embed-poster-text">
          <b>{info.label}</b>
          <span title={title ?? undefined}>
            <Clip text={title ?? K.hostOf(url)} />
          </span>
        </span>
      </button>
    </div>
  );
}

/** Documents, sheets, designs: a compact row (glyph, title, host, Open, Load); Load opens the full frame. */
function EmbedRow({ info, title, url, onPlay, open }: PosterProps & { info: EmbedProviderInfo; url: string; open(e: React.MouseEvent): void }) {
  return (
    <div className="os-embed-row">
      <span className="os-embed-row-glyph" aria-hidden="true"><FileIcon size={18} /></span>
      <span className="os-embed-poster-text">
        <b title={title ?? undefined}>
          <Clip text={title ?? info.label} />
        </b>
        <span>{title ? `${info.label} · ${K.hostOf(url)}` : K.hostOf(url)}</span>
      </span>
      <a className="os-embed-row-open" href={url} onClick={open} draggable={false}>
        Open<ExternalLink size={12} aria-hidden="true" />
      </a>
      <button type="button" className="os-embed-play" onClick={onPlay} aria-label={`Load ${info.label}${title ? `: ${title}` : ""}`}>Load</button>
    </div>
  );
}

function useEmbedMeta(url: string | null, on: boolean) {
  const { services } = K.useKit();
  const { value } = K.useUnfurl(url, on);
  const thumb = K.useFiles(services, () => K.ownSrc(services.fileUrl && ((r) => services.fileUrl!(r)), value?.image));
  return { title: value?.title || null, thumb };
}

/** Iframe attributes for every embed: sandboxed, no referrer leak beyond the origin. */
const EMBED_FRAME = {
  sandbox: "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-presentation allow-forms",
  allow: "autoplay; fullscreen; picture-in-picture; encrypted-media; clipboard-write",
  referrerPolicy: "strict-origin-when-cross-origin" as const,
};

/** Video players start playing once loaded: the reader's click is the gesture. */
function embedSrc(t: EmbedTarget): string {
  if (t.provider !== "youtube" && t.provider !== "loom") return t.src;
  const u = new URL(t.src);
  u.searchParams.set("autoplay", "1");
  return u.toString();
}

function EmbedFull({ attrs, selected, update }: ViewProps<NodeAttrsMap["embed"]>) {
  const { services, editable, edit } = K.useKit();
  const ref = useRef<HTMLDivElement>(null);
  const [st, setSt] = useState<Loaded>({ state: "poster" });
  const [dragH, setDragH] = useState<number | null>(null);
  const box = K.embedBox(attrs, st, dragH);
  const { url, row } = box;
  const info = box.info && withLabel(box.info);
  const play = usePlay(ref, url, st, setSt);
  const Handle = editable && update ? edit?.EmbedHandle : undefined;
  const { title, thumb } = useEmbedMeta(url, !!info);
  const open = (e: React.MouseEvent) => {
    e.preventDefault();
    if (url) services.openLink?.(url);
  };
  const body = () => {
    // oxlint-disable-next-line react/iframe-missing-sandbox -- EMBED_FRAME carries the sandbox
    if (st.state === "frame") return <iframe title={st.target.label} src={embedSrc(st.target)} loading="lazy" {...EMBED_FRAME} />;
    if (row) return <EmbedRow info={info!} title={title} url={url!} onPlay={play} open={open} />;
    // Without provider info or a valid URL the poster is the "not supported" notice.
    return <EmbedPoster info={st.state === "refused" ? undefined : info} title={title} url={url} thumb={thumb} onPlay={play} />;
  };
  const handle = () =>
    Handle && selected && !row ? (
      <Suspense fallback={null}>
        <Handle frame={ref} onPreview={setDragH} update={update!} />
      </Suspense>
    ) : null;
  const foot = (
    <>
      <span className="os-embed-label">{info?.label ?? "Embed"}</span>
      <a href={url ?? undefined} onClick={open} draggable={false}>
        Open <ExternalLink size={12} aria-hidden="true" />
      </a>
    </>
  );
  return (
    <K.EmbedBox attrs={attrs} selected={selected} box={box} frame={ref} foot={foot}>
      {body()}
      {handle()}
    </K.EmbedBox>
  );
}

export default function embedView(parts: EmbedParts) {
  K = parts;
  return EmbedFull;
}
