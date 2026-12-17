// The URL prompt (embed / link card commands without a URL) and the paste choice menu (lazy chunk).
import { useEffect, useId, useRef, type RefObject } from "react";
import { FieldMark, useForm } from "../../../../../../ui";
import type { Editor } from "@tiptap/core";
import type { EditorView } from "@tiptap/pm/view";
import { CircleAlert, Link2, PanelTop, SquarePlay } from "lucide-react";
import { Popover } from "../../../ui/Popover";
import { MenuList, type MenuEntry } from "../../../ui/MenuList";
import { embedProvider, parseEmbed, type EmbedProviderInfo, type EmbedTarget } from "../../../embeds";
import type { EmbedProvider } from "../../../../schema/types";

const EMBED_SUPPORTED = "YouTube, Loom, Google Drive, Docs, Sheets and Slides, and Figma";
/** Prompt placeholders: the shape of a link people copy from each product. */
const EXAMPLE: Record<EmbedProvider, string> = {
  youtube: "https://www.youtube.com/watch?v=…",
  loom: "https://www.loom.com/share/…",
  gdrive: "https://drive.google.com/file/d/…",
  gdocs: "https://docs.google.com/document/d/…",
  gsheets: "https://docs.google.com/spreadsheets/d/…",
  gslides: "https://docs.google.com/presentation/d/…",
  figma: "https://www.figma.com/design/…",
  canvas: "https://…/c/…",
};
import { act, mediaKey, type PasteMenu as Menu, type Prompt } from "./state";
import "./bars.css";
import { cardNode, embedNode, insertBlockTr, pasteChoices, pickPaste, type PasteChoice } from "./insert";

const isHttps = (url: string) => /^https:\/\/[^/\s]/i.test(url);

const LINK_CARD_URL = /^(https?|omegastar):\/\/\S+$/i;

/** Why `url` can't be used for this prompt, in words a person can act on; null when it can. */
export function refusal(prompt: Pick<Prompt, "kind" | "provider">, url: string): string | null {
  const u = url.trim();
  if (prompt.kind === "linkCard") return LINK_CARD_URL.test(u) ? null : "Paste a full web link that starts with https://.";
  return embedRefusal(prompt.provider, u);
}

function embedRefusal(provider: Prompt["provider"], u: string): string | null {
  const info = embedProvider(provider);
  const target = parseEmbed(u);
  if (target && (!info || target.provider === info.id)) return null;
  if (!isHttps(u) && !/^omegastar:/i.test(u)) return "Paste a full link that starts with https://.";
  if (info) return wrongProviderWords(info, target);
  return `This link can't be embedded. Embeds work with ${EMBED_SUPPORTED}. Try a link card instead.`;
}

function wrongProviderWords(info: EmbedProviderInfo, target: EmbedTarget | null): string {
  const example = EXAMPLE[info.id];
  if (target) return `That is a ${target.label} link, not ${info.label}. Paste a link like ${example}`;
  return `That is not a ${info.label} link. Paste a link like ${example}`;
}

function blockRect(view: EditorView, pos: number): DOMRect | null {
  const max = view.state.doc.content.size;
  const p = Math.max(0, Math.min(pos, max));
  const dom = view.nodeDOM(p);
  if (dom instanceof Element) return dom.getBoundingClientRect();
  const c = view.coordsAtPos(p);
  return new DOMRect(c.left, c.top, 0, c.bottom - c.top);
}

function titleOf(prompt: Prompt): string {
  if (prompt.kind === "linkCard") return "Link card";
  const info = embedProvider(prompt.provider);
  return info ? `Embed ${info.label}` : "Embed";
}

function hintOf(prompt: Prompt): string {
  if (prompt.kind === "linkCard") return "Any web link. The card shows its title, summary and image.";
  const info = embedProvider(prompt.provider);
  return info ? `Paste the link to the ${info.label} item.` : `Works with ${EMBED_SUPPORTED}.`;
}

/** Popovers paint hidden until placed, and a hidden field can't take focus: focus once it is shown. */
function useFocusWhenShown(ref: RefObject<HTMLInputElement | null>): void {
  useEffect(() => {
    let tries = 0;
    let id = 0;
    const tick = () => {
      const el = ref.current;
      if (el && getComputedStyle(el).visibility === "visible") {
        el.focus();
        el.select();
      } else if ((tries += 1) < 30) id = requestAnimationFrame(tick);
    };
    id = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(id);
  }, [ref]);
}

export function UrlPrompt({ editor, prompt }: { editor: Editor; prompt: Prompt }) {
  const input = useRef<HTMLInputElement>(null);
  useFocusWhenShown(input);
  const msg = useId();
  const info = embedProvider(prompt.provider);
  const close = (focus: boolean) => {
    act(editor.view, { type: "prompt", prompt: null });
    if (focus) editor.view.focus();
  };
  // No draft: the prompt belongs to a place in the document that a reload doesn't keep.
  const form = useForm({
    formKey: null,
    initial: { url: prompt.initial ?? "" },
    rules: { url: { label: "Link", required: true, check: (v) => (typeof v === "string" ? refusal(prompt, v) : null) } },
    onSubmit: ({ url }: { url: string }) => {
      const u = url.trim();
      const { state } = editor;
      const node = prompt.kind === "embed" ? embedNode(state.schema, u, info?.id) : cardNode(state.schema, u);
      if (!node) throw new Error("This link can't be used here.");
      editor.view.dispatch(insertBlockTr(state.tr, prompt.anchor.pos, node).setMeta(mediaKey, { type: "prompt", prompt: null }));
      editor.view.focus();
    },
  });
  // A link pasted in that can't be used here says why at once.
  const shown = useRef(false);
  useEffect(() => {
    if (shown.current) return;
    shown.current = true;
    const why = prompt.initial ? refusal(prompt, prompt.initial) : null;
    if (why) form.setError("url", why);
  });
  const url = form.input("url");
  const error = form.errors.url ?? form.message;
  return (
    <Popover open anchor={() => blockRect(editor.view, prompt.anchor.pos)} placement="bottom-start" onClose={(r) => close(r === "escape")} className="os-media-prompt" role="dialog" label={titleOf(prompt)}>
      <form {...form.formProps}>
        <label className="os-media-prompt-title" htmlFor={url.id}>
          {titleOf(prompt)}
          <FieldMark required={url.required} />
        </label>
        <input
          ref={input}
          className="os-field"
          type="url"
          spellCheck={false}
          placeholder={info ? EXAMPLE[info.id] : "https://"}
          {...url}
          aria-describedby={msg}
        />
        <div id={msg} className={`os-media-prompt-msg${error ? " is-error" : ""}`} role={error ? "alert" : undefined}>
          {error ? <CircleAlert size={14} aria-hidden="true" /> : null}
          <span>{error ?? hintOf(prompt)}</span>
        </div>
        <div className="os-media-prompt-actions">
          <button type="button" className="btn ghost" onClick={() => close(true)}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!url.value.trim()}>{prompt.kind === "embed" ? "Embed" : "Insert card"}</button>
        </div>
      </form>
    </Popover>
  );
}

const CHOICE: Record<PasteChoice, { label: string; icon: typeof Link2 }> = {
  embed: { label: "Embed", icon: SquarePlay },
  linkCard: { label: "Link card", icon: PanelTop },
  link: { label: "Link", icon: Link2 },
};

function lineEnd(view: EditorView, pos: number): DOMRect | null {
  const para = view.state.doc.nodeAt(pos);
  if (!para) return null;
  const c = view.coordsAtPos(Math.min(pos + para.nodeSize - 1, view.state.doc.content.size));
  return new DOMRect(c.left, c.top, 0, c.bottom - c.top);
}

export function PasteMenu({ editor, menu }: { editor: Editor; menu: Menu }) {
  const target = parseEmbed(menu.url);
  const detail: Record<PasteChoice, string> = { embed: target ? `Play the ${target.label} item in the page` : "", linkCard: "A preview with title and image", link: "Keep it as text" };
  const items: MenuEntry[] = pasteChoices(menu.embeddable).map((c) => {
    const I = CHOICE[c].icon;
    return { key: c, label: CHOICE[c].label, icon: <I size={16} />, detail: detail[c] };
  });
  return (
    <Popover open anchor={() => lineEnd(editor.view, menu.anchor.pos)} placement="bottom-start" onClose={() => act(editor.view, { type: "menu", menu: null })} className="os-media-pastemenu">
      <MenuList items={items} active={menu.active} label="Paste as" onActive={(active) => act(editor.view, { type: "menu", menu: { ...menu, active } })} onPick={(it) => pickPaste(editor.view, it.key as PasteChoice)} />
      <div className="os-suggest-foot">↑↓ choose · ↵ pick · Esc keeps the link</div>
    </Popover>
  );
}
