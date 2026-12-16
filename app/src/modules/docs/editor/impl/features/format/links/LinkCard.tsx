// The link card (hover or caret): title over URL, then Open, Copy, Use page title, Edit, Remove. Every action
// re-resolves its link from the document at click time (`resolve()`), never from what the card opened with (bug 6).
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Check, Copy, ExternalLink, LoaderCircle, Pencil, Type, Unlink } from "lucide-react";
import { tipProps, TipLayer } from "../ui/tips";
import { copyText } from "../../../../clipboard";
import type { LinkRange } from "./ranges";
import { displayHref, isBareLinkText, isPerViewerLink, linkLabel, pageRefOf } from "./url";

export type CardStatus = "copied" | "copy-failed" | "loading" | "no-title" | null;

export interface LinkCardProps {
  link: LinkRange;
  /** Waiting for its smart title. */
  pending: boolean;
  editable: boolean;
  /** The link as the document has it now (null once it is gone). */
  resolve(): LinkRange | null;
  onOpen(href: string): void;
  onEdit(link: LinkRange): void;
  onRemove(link: LinkRange): void;
  /** Re-fetch the page title and use it as the text (one undo step); resolves false when there is none. */
  onUseTitle(link: LinkRange): Promise<boolean>;
}


/** The title line: the link's own text unless it is the URL or its automatic label. */
export function cardTitle(link: LinkRange, pending: boolean): string | null {
  if (pending) return null;
  const text = link.text.trim();
  if (text === "" || isBareLinkText(text, link.href) || text === link.href || text === linkLabel(link.href)) return null;
  return text;
}

const STATUS_TEXT: Record<Exclude<CardStatus, null>, string> = { copied: "Link copied", "copy-failed": "Couldn't copy the link", loading: "", "no-title": "No page title found" };

function useStatus() {
  const [status, setStatus] = useState<CardStatus>(null);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const flash = (next: CardStatus, ms: number) => {
    window.clearTimeout(timer.current);
    setStatus(next);
    if (next && ms > 0) timer.current = window.setTimeout(() => setStatus(null), ms);
  };
  return [status, flash] as const;
}

const keep = (e: MouseEvent) => e.preventDefault();

type Click = () => void;

function CardTitleLine({ pending, title }: { pending: boolean; title: string | null }) {
  if (pending) return <span className="os-fmt-card-title is-pending">Fetching title…</span>;
  return title ? <span className="os-fmt-card-title">{title}</span> : null;
}

function CardHead({ link, pending, title, onOpen }: { link: LinkRange; pending: boolean; title: string | null; onOpen: Click }) {
  const url = displayHref(link.href);
  return (
    <button type="button" className="os-fmt-card-link" onClick={onOpen} title={link.href} aria-label={`Open ${title ?? link.href}`}>
      <CardTitleLine pending={pending} title={title} />
      <span className="os-fmt-card-url">
        <span className="os-fmt-card-host">{url.host}</span>
        {url.rest}
      </span>
    </button>
  );
}

function CopyButton({ copied, onClick }: { copied: boolean; onClick: Click }) {
  return (
    <button type="button" className="os-ib" onClick={onClick} {...tipProps(copied ? "Copied" : "Copy link")}>
      {copied ? <Check size={16} strokeWidth={2} aria-hidden="true" /> : <Copy size={16} strokeWidth={2} aria-hidden="true" />}
    </button>
  );
}

function UseTitleButton({ loading, pending, onClick }: { loading: boolean; pending: boolean; onClick: Click }) {
  return (
    <button type="button" className="os-ib" onClick={onClick} disabled={loading || pending} aria-busy={loading || undefined} {...tipProps("Use page title")}>
      {loading ? <LoaderCircle size={16} strokeWidth={2} aria-hidden="true" /> : <Type size={16} strokeWidth={2} aria-hidden="true" />}
    </button>
  );
}

function EditButtons({ onEdit, onRemove }: { onEdit: Click; onRemove: Click }) {
  return (
    <>
      <button type="button" className="os-ib" onClick={onEdit} {...tipProps("Edit link", "link")}>
        <Pencil size={16} strokeWidth={2} aria-hidden="true" />
      </button>
      <button type="button" className="os-ib" onClick={onRemove} {...tipProps("Remove link")}>
        <Unlink size={16} strokeWidth={2} aria-hidden="true" />
      </button>
    </>
  );
}

const isInternalHref = (href: string): boolean => pageRefOf(href) !== null || isPerViewerLink(href);

export function LinkCard(p: LinkCardProps) {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const [status, flash] = useStatus();
  const title = cardTitle(p.link, p.pending);
  const act = (fn: (l: LinkRange) => void) => () => {
    const now = p.resolve();
    if (now) fn(now);
  };
  const copy = act((l) => void copyText(l.href).then((ok) => flash(ok ? "copied" : "copy-failed", ok ? 1600 : 2600)));
  const useTitle = act((l) => {
    flash("loading", 0);
    void p.onUseTitle(l).then((ok) => flash(ok ? null : "no-title", ok ? 0 : 2600));
  });
  return (
    <div ref={setRoot} className="os-fmt-card" onMouseDown={keep}>
      <CardHead link={p.link} pending={p.pending} title={title} onOpen={act((l) => p.onOpen(l.href))} />
      <span className="os-fmt-card-status" role="status" aria-live="polite">{status ? STATUS_TEXT[status] : ""}</span>
      <div className="os-fmt-card-actions" role="group" aria-label="Link actions">
        <button type="button" className="os-ib" onClick={act((l) => p.onOpen(l.href))} {...tipProps("Open link")}>
          <ExternalLink size={16} strokeWidth={2} aria-hidden="true" />
        </button>
        <CopyButton copied={status === "copied"} onClick={copy} />
        {p.editable && !isInternalHref(p.link.href) ? <UseTitleButton loading={status === "loading"} pending={p.pending} onClick={useTitle} /> : null}
        {p.editable ? <EditButtons onEdit={act(p.onEdit)} onRemove={act(p.onRemove)} /> : null}
      </div>
      <TipLayer root={root} />
    </div>
  );
}
