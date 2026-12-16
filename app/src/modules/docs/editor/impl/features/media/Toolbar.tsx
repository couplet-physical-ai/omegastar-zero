// Floating controls above a selected image, file, embed or link card. Anchored to the node's live element; Tab
// from the editor enters it, ← → move, Esc goes back. Alt text and size edit in place of the buttons.
import { useEffect, useState, type ReactNode } from "react";
import { type FieldBinding, fieldAria, FieldError, FieldMark, useForm } from "../../../../../../ui";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Captions, Check, Download, ExternalLink, ImageUp, Link, Link2, Maximize2, PanelTop, RefreshCw, Scaling, SquarePlay, Trash2 } from "lucide-react";
import { Popover } from "../../../ui/Popover";
import { invalidate } from "../../../views/cache";
import { editCaption } from "./chrome";
import { parseEmbed } from "../../../embeds";
import { cardUrlOk, embedUrlOk } from "../../../embedInfo";
import type { FeatureCtx } from "../types";
import { IconButton, rovingKeys, Sep } from "./ui";
import { AlignImageCenter, AlignImageLeft, AlignImageRight, ImageFull, ImageWide, WrapImageLeft, WrapImageRight } from "./icons";
import { absolute, canPreviewFile, convertAt, deleteAt, download, fileHref, linkParagraph, nodeAt, setAttrs } from "./actions";
import { cardNode, embedNode } from "./insert";
import { COPY_FAILED, useCopyState } from "../../../clipboard";
import { pickFiles } from "./extension";
import { startReplace } from "./uploads";
import "./bars.css";

export interface BarProps {
  editor: Editor;
  ctx: FeatureCtx;
  pos: number;
  node: PMNode;
  onView(pos: number): void;
}
type Mode = "buttons" | "alt" | "size";
type ModeProps = BarProps & { setMode(m: Mode): void };

const LABEL: Record<string, string> = { image: "Image", file: "File", embed: "Embed", linkCard: "Link card" };
const ALIGNS: [string, string, () => ReactNode][] = [
  ["left", "Align left", AlignImageLeft],
  ["center", "Align center", AlignImageCenter],
  ["right", "Align right", AlignImageRight],
  ["wrapLeft", "Wrap text, image on the left", WrapImageLeft],
  ["wrapRight", "Wrap text, image on the right", WrapImageRight],
  ["wide", "Wide", ImageWide],
  ["full", "Full width", ImageFull],
];
const icon = (I: typeof Link) => <I size={16} aria-hidden="true" />;

function inNode(editor: Editor, pos: number, selector: string): HTMLElement | null {
  const dom = editor.view.nodeDOM(pos);
  if (!(dom instanceof HTMLElement)) return null;
  return dom.querySelector<HTMLElement>(selector) ?? dom;
}

/** The measured box (image frame, embed frame, card). */
export const frameOf = (editor: Editor, pos: number) => inNode(editor, pos, ".os-image-frame, .os-embed-frame, .os-file, .os-linkcard > a");
/** What the toolbar avoids covering: the whole figure (caption and embed footer included). */
const anchorOf = (editor: Editor, pos: number) => inNode(editor, pos, ".os-image, .os-embed, .os-file, .os-linkcard > a");

function CopyButton({ text, label }: { text: string | null; label: string }) {
  const [state, copy] = useCopyState(1500);
  const shown = state === "copied" ? "Copied" : state === "failed" ? COPY_FAILED : label;
  return <IconButton label={shown} icon={icon(state === "copied" ? Check : Link)} disabled={!text} onClick={() => copy(text)} />;
}

const DeleteButton = ({ editor, pos, type }: { editor: Editor; pos: number; type: string }) => (
  <IconButton label="Delete" keys="Backspace" danger icon={icon(Trash2)} onClick={() => deleteAt(editor, pos, type)} />
);

function ImageButtons({ editor, ctx, pos, node, onView, setMode }: ModeProps) {
  const a = node.attrs;
  const dl = fileHref(ctx.services, a, true);
  const bleed = a.align === "wide" || a.align === "full";
  const replace = () => pickFiles("image/*", false, (files) => a.blockId && startReplace(editor.view, ctx, a.blockId, files[0]!));
  return (
    <>
      {ALIGNS.map(([v, label, Glyph]) => <IconButton key={v} label={label} icon={<Glyph />} pressed={a.align === v} onClick={() => setAttrs(editor, pos, "image", { align: v })} />)}
      <Sep />
      <IconButton label="Resize" icon={icon(Scaling)} disabled={bleed} onClick={() => setMode("size")} />
      <IconButton label={a.caption === null ? "Add caption" : "Edit caption"} icon={icon(Captions)} onClick={() => editCaption(a.blockId)} />
      <IconButton label={a.alt ? "Edit alt text" : "Add alt text"} icon={null} text="Alt" onClick={() => setMode("alt")} />
      <Sep />
      <IconButton label="View" keys="Space" icon={icon(Maximize2)} onClick={() => onView(pos)} />
      <IconButton label="Replace image" icon={icon(ImageUp)} onClick={replace} />
      <IconButton label="Download" icon={icon(Download)} disabled={!dl} onClick={() => dl && download(dl, a.alt || "image")} />
      <CopyButton label="Copy image link" text={fileHref(ctx.services, a) && absolute(fileHref(ctx.services, a)!)} />
      <Sep />
      <DeleteButton editor={editor} pos={pos} type="image" />
    </>
  );
}

function FileButtons({ editor, ctx, pos, node, onView }: ModeProps) {
  const a = node.attrs;
  const dl = fileHref(ctx.services, a, true);
  const href = fileHref(ctx.services, a);
  return (
    <>
      {canPreviewFile(a.mime) ? <IconButton label="Preview" keys="Space" icon={icon(Maximize2)} onClick={() => onView(pos)} /> : null}
      <IconButton label="Download" icon={icon(Download)} disabled={!dl} onClick={() => dl && download(dl, a.name || "file")} />
      <CopyButton label="Copy file link" text={href && absolute(href)} />
      <Sep />
      <DeleteButton editor={editor} pos={pos} type="file" />
    </>
  );
}

function EmbedButtons({ editor, ctx, pos, node, setMode }: ModeProps) {
  const url = node.attrs.url as string | null;
  const { schema } = editor.state;
  return (
    <>
      <IconButton label="Resize" icon={icon(Scaling)} onClick={() => setMode("size")} />
      <Sep />
      <IconButton label="Open in a new tab" icon={icon(ExternalLink)} disabled={!embedUrlOk(url)} onClick={() => embedUrlOk(url) && ctx.services.openLink(url)} />
      <CopyButton label="Copy link" text={url} />
      <Sep />
      <IconButton label="Show as link card" icon={icon(PanelTop)} disabled={!url} onClick={() => url && convertAt(editor, pos, "embed", cardNode(schema, url))} />
      <IconButton label="Convert to link" icon={icon(Link2)} disabled={!url} onClick={() => url && convertAt(editor, pos, "embed", linkParagraph(schema, url))} />
      <Sep />
      <DeleteButton editor={editor} pos={pos} type="embed" />
    </>
  );
}

function CardButtons({ editor, ctx, pos, node }: ModeProps) {
  const url = node.attrs.url as string | null;
  const { schema } = editor.state;
  return (
    <>
      <IconButton label="Open in a new tab" icon={icon(ExternalLink)} disabled={!cardUrlOk(url)} onClick={() => cardUrlOk(url) && ctx.services.openLink(url)} />
      <CopyButton label="Copy link" text={url} />
      <IconButton label="Refresh preview" icon={icon(RefreshCw)} disabled={!url} onClick={() => url && invalidate(`unfurl:${url}`)} />
      <Sep />
      {url && parseEmbed(url) ? <IconButton label="Show as embed" icon={icon(SquarePlay)} onClick={() => convertAt(editor, pos, "linkCard", embedNode(schema, url))} /> : null}
      <IconButton label="Convert to link" icon={icon(Link2)} disabled={!url} onClick={() => url && convertAt(editor, pos, "linkCard", linkParagraph(schema, url))} />
      <Sep />
      <DeleteButton editor={editor} pos={pos} type="linkCard" />
    </>
  );
}

const BUTTONS: Record<string, (p: ModeProps) => ReactNode> = { image: ImageButtons, file: FileButtons, embed: EmbedButtons, linkCard: CardButtons };

function done(editor: Editor, setMode: (m: Mode) => void): void {
  setMode("buttons");
  editor.view.focus();
}

// The alt text and size forms keep no draft: they belong to a node at a place in the document, which moves.
function AltField({ editor, pos, node, setMode }: ModeProps) {
  const form = useForm({
    formKey: null,
    initial: { alt: String(node.attrs.alt ?? "") },
    rules: { alt: { label: "Alt text", maxLength: 1000 } },
    onSubmit: ({ alt }: { alt: string }) => {
      setAttrs(editor, pos, "image", { alt: alt.trim() });
      done(editor, setMode);
    },
  });
  const alt = form.input("alt");
  return (
    <form {...form.formProps} className="os-media-form">
      <label className="os-media-form-label" htmlFor={alt.id}>
        Alt text
        <FieldMark required={alt.required} />
      </label>
      <input className="os-field os-media-alt" autoFocus placeholder="Describe the image for people who can't see it" {...alt} onKeyDown={(e) => e.key === "Escape" && (e.preventDefault(), e.stopPropagation(), done(editor, setMode))} />
      <button type="submit" className="btn primary">Save</button>
      {form.errors.alt ? (
        <div className="os-media-form-error">
          <FieldError field={form.field("alt") as FieldBinding} />
        </div>
      ) : null}
    </form>
  );
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function columnWidth(el: HTMLElement | null): number {
  const box = el?.closest(".os-node")?.parentElement;
  if (!box) return 0;
  const cs = getComputedStyle(box);
  return Math.round(box.clientWidth - parseFloat(cs.paddingLeft || "0") - parseFloat(cs.paddingRight || "0"));
}

function SizeField({ editor, pos, node, setMode }: ModeProps) {
  const image = node.type.name === "image";
  const el = frameOf(editor, pos);
  const now = image ? (node.attrs.width ?? el?.getBoundingClientRect().width) : (node.attrs.height ?? el?.getBoundingClientRect().height);
  const apply = (v: number | null) => {
    const attr = image ? { width: v === null ? null : clamp(Math.round(v), 16, 4000) } : { height: v === null ? null : clamp(Math.round(v), 120, 2000) };
    setAttrs(editor, pos, node.type.name, attr);
    done(editor, setMode);
  };
  const form = useForm({
    formKey: null,
    initial: { size: now ? String(Math.round(now)) : "" },
    rules: { size: { label: image ? "Width" : "Height", required: true, format: "integer" } },
    onSubmit: ({ size }: { size: string }) => apply(Number.parseInt(size, 10)),
  });
  const size = form.field("size");
  const typed = Number.parseInt(size.value, 10);
  return (
    <form {...form.formProps} className="os-media-form">
      <label className="os-media-form-label" htmlFor={size.id}>
        {image ? "Width" : "Height"}
        <FieldMark required={size.required} />
      </label>
      <input
        id={size.id}
        name={size.name}
        className="os-field os-media-num"
        inputMode="numeric"
        value={size.value}
        autoFocus
        {...fieldAria(size as FieldBinding)}
        onChange={(e) => size.onChange(e.target.value.replace(/[^0-9]/g, "").slice(0, 4))}
        onKeyDown={(e) => e.key === "Escape" && (e.preventDefault(), e.stopPropagation(), done(editor, setMode))}
      />
      <span className="os-media-unit">px</span>
      {image ? (
        <>
          <button type="button" className="btn ghost" disabled={!node.attrs.naturalWidth} onClick={() => apply(node.attrs.naturalWidth)}>Original</button>
          <button type="button" className="btn ghost" onClick={() => apply(columnWidth(el) || null)}>Fit width</button>
        </>
      ) : (
        <button type="button" className="btn ghost" onClick={() => apply(null)}>Reset</button>
      )}
      <button type="submit" className="btn primary" disabled={!Number.isFinite(typed)}>Apply</button>
      {size.error ? (
        <div className="os-media-form-error">
          <FieldError field={size as FieldBinding} />
        </div>
      ) : null}
    </form>
  );
}

export function MediaToolbar(props: BarProps) {
  const { editor, pos, node } = props;
  const [mode, setMode] = useState<Mode>("buttons");
  const type = node.type.name;
  // oxlint-disable-next-line react/exhaustive-effect-dependencies, react/set-state-in-effect -- listed on purpose to re-run when they change; resets local state when its input changes
  useEffect(() => setMode("buttons"), [pos, type]);
  const el = anchorOf(editor, pos);
  if (!el || !nodeAt(editor, pos, type)) return null;
  const Body = mode === "alt" ? AltField : mode === "size" ? SizeField : BUTTONS[type]!;
  return (
    <Popover open anchor={el} placement="top" gap={10} className="os-media-bar" role={mode === "buttons" ? "toolbar" : "group"} label={`${LABEL[type]} options`} bar>
      <div className="os-tb" data-media-toolbar="" onKeyDown={(e) => mode === "buttons" && rovingKeys(e, () => editor.view.focus())}>
        <Body {...props} setMode={setMode} />
      </div>
    </Popover>
  );
}
