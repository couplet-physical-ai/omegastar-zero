// The link popover: a card (hover or caret in a link) or the form (Mod-K, toolbar, bubble, card Edit). Positions
// and ranges are read live from the document; the form's range follows every transaction while it is open.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { posToDOMRect, type Editor } from "@tiptap/core";
import { useEditorState } from "@tiptap/react";
import type { Transaction } from "@tiptap/pm/state";
import { Popover, type Anchor } from "../../../../ui/Popover";
import type { FeatureCtx } from "../../types";
import { openHref } from "../actions";
import { formatStorage } from "../extension";
import { applyLink, applyPage, formFor, removeLink } from "./apply";
import { LinkCard } from "./LinkCard";
import { LinkForm, type FormResult, type FormValue } from "./LinkForm";
import { anchorLink, caretLink, sameRange, type LinkRange } from "./ranges";
import { LINK_REFUSED } from "../../../link";
import { replaceLinkText, smartEntries } from "./smart";

export interface FormState extends FormValue {
  from: number;
  to: number;
}

interface HoverState extends LinkRange {
  anchor: HTMLElement;
}

const HOVER_OPEN_MS = 350;
const HOVER_CLOSE_MS = 250;

function rangeAnchor(editor: Editor, from: number, to: number): Anchor {
  return () => {
    if (editor.isDestroyed) return null;
    const size = editor.state.doc.content.size;
    return posToDOMRect(editor.view, Math.min(from, size), Math.min(to, size));
  };
}

function useFormRange(editor: Editor, form: FormState | null, setForm: (f: (c: FormState | null) => FormState | null) => void) {
  useEffect(() => {
    if (!form) return;
    const onTr = ({ transaction }: { transaction: Transaction }) => {
      if (!transaction.docChanged) return;
      setForm((c) => (c ? { ...c, from: transaction.mapping.map(c.from, -1), to: transaction.mapping.map(c.to, 1) } : c));
    };
    editor.on("transaction", onTr);
    return () => void editor.off("transaction", onTr);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- left out on purpose: a change there needs no re-run
  }, [editor, form !== null, setForm]); // eslint-disable-line react-hooks/exhaustive-deps
}

function useHover(editor: Editor, blocked: () => boolean) {
  const [hover, setHover] = useState<HoverState | null>(null);
  const timers = useRef({ open: 0, close: 0 });
  const dismissed = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const dom = editor.view.dom;
    const t = timers.current;
    const onOver = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.("a[href]:not([data-type])") as HTMLElement | null;
      if (!a || !dom.contains(a) || a === dismissed.current || !anchorLink(editor, a)) return;
      window.clearTimeout(t.close);
      window.clearTimeout(t.open);
      t.open = window.setTimeout(() => {
        const range = blocked() ? null : anchorLink(editor, a);
        if (range) setHover((h) => (h?.anchor === a && sameRange(h, range) ? h : { ...range, anchor: a }));
      }, HOVER_OPEN_MS);
    };
    const onOut = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.("a[href]");
      if (!a || (e.relatedTarget instanceof Node && a.contains(e.relatedTarget))) return;
      if (dismissed.current === a) dismissed.current = null;
      window.clearTimeout(t.open);
      t.close = window.setTimeout(() => setHover(null), HOVER_CLOSE_MS);
    };
    const onClick = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLElement | null;
      if (editor.isEditable || !a) return;
      window.clearTimeout(t.open);
      dismissed.current = a;
      setHover(null);
    };
    dom.addEventListener("mouseover", onOver);
    dom.addEventListener("mouseout", onOut);
    dom.addEventListener("click", onClick);
    return () => {
      window.clearTimeout(t.open);
      window.clearTimeout(t.close);
      dom.removeEventListener("mouseover", onOver);
      dom.removeEventListener("mouseout", onOut);
      dom.removeEventListener("click", onClick);
    };
  }, [editor, blocked]);
  useEffect(() => {
    if (!hover) return;
    const onTr = ({ transaction }: { transaction: Transaction }) => {
      if (!transaction.docChanged) return;
      setHover((h) => {
        const r = h ? anchorLink(editor, h.anchor) : null;
        return h && r ? (sameRange(r, h) ? h : { ...r, anchor: h.anchor }) : null;
      });
    };
    editor.on("transaction", onTr);
    return () => void editor.off("transaction", onTr);
  }, [editor, hover]);
  const keepOpen = () => window.clearTimeout(timers.current.close);
  const leave = () => {
    timers.current.close = window.setTimeout(() => setHover(null), HOVER_CLOSE_MS);
  };
  return { hover, setHover, dismissed, keepOpen, leave };
}

function visibleCaret(caret: LinkRange | null, suppress: number | null): LinkRange | null {
  return caret && suppress !== caret.to ? caret : null;
}

/** The card's link is still waiting for its smart title. */
function isPending(editor: Editor, card: LinkRange | null): boolean {
  if (!card) return false;
  return smartEntries(editor.state).some((e) => e.status === "pending" && e.from < card.to && e.to > card.from);
}

function popoverChrome(form: FormState | null): { className: string; role?: "dialog"; label?: string } {
  if (!form) return { className: "os-fmt-layer os-fmt-cardpop", role: undefined, label: undefined };
  return { className: "os-fmt-layer os-fmt-formpop", role: "dialog", label: form.existing ? "Edit link" : "Add link" };
}

export function LinkMenu({ editor, ctx }: { editor: Editor; ctx: FeatureCtx }) {
  const storage = formatStorage(editor);
  const [form, setForm] = useState<FormState | null>(null);
  const [suppress, setSuppress] = useState<number | null>(null);
  const formRef = useRef(form);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  formRef.current = form;
  const blocked = useCallback(() => formRef.current !== null || storage.bubbleOpen, [storage]);
  const { hover, setHover, dismissed, keepOpen, leave } = useHover(editor, blocked);
  const caret = useEditorState({ editor, selector: ({ editor: e }) => caretLink(e), equalityFn: sameRange });
  const entriesKey = useEditorState({ editor, selector: ({ editor: e }) => smartEntries(e.state).map((x) => `${x.from}:${x.to}:${x.status}`).join("|") });
  useFormRange(editor, form, setForm);

  useEffect(() => {
    if (suppress === null) return;
    const onSel = () => editor.state.selection.from !== suppress && setSuppress(null);
    editor.on("selectionUpdate", onSel);
    return () => void editor.off("selectionUpdate", onSel);
  }, [editor, suppress]);

  const openEditor = useCallback(
    (range?: LinkRange | null, refused = false): boolean => {
      if (!editor.isEditable) return false;
      storage.hideBubble?.();
      setHover(null);
      const f = formFor(editor.state, range ?? null);
      setForm(refused ? { ...f, href: "", refused } : f);
      return true;
    },
    [editor, storage, setHover],
  );

  useEffect(() => {
    // oxlint-disable-next-line react/immutability -- tiptap storage is the editor's mutable object, not React state
    storage.openLink = () => openEditor();
    const onTr = ({ transaction }: { transaction: Transaction }) => void (transaction.getMeta(LINK_REFUSED) && openEditor(null, true));
    editor.on("transaction", onTr);
    return () => {
      storage.openLink = null;
      editor.off("transaction", onTr);
    };
  }, [editor, storage, openEditor]);
  useEffect(() => {
    // oxlint-disable-next-line react/immutability -- tiptap storage is the editor's mutable object, not React state
    storage.linkFormOpen = form !== null;
  }, [storage, form]);

  const closeForm = (refocus: boolean) => {
    const cur = formRef.current;
    setForm(null);
    if (!refocus || !cur || editor.isDestroyed) return;
    const size = editor.state.doc.content.size;
    const from = Math.min(cur.from, size);
    const to = Math.min(cur.to, size);
    // oxlint-disable-next-line react/immutability -- tiptap storage is the editor's mutable object, not React state
    storage.quiet = { from, to };
    editor.chain().focus().setTextSelection({ from, to }).run();
  };
  const apply = (r: FormResult) => {
    const cur = formRef.current;
    if (!cur) return;
    setForm(null);
    if (r.kind === "page") applyPage(editor, cur, r.page, r.text);
    else applyLink(editor, cur, r.text, r.href, storage.titles);
    setSuppress(editor.state.selection.from);
  };
  const unlink = (range: LinkRange) => {
    setForm(null);
    setHover(null);
    removeLink(editor, range);
  };
  const useTitle = async (range: LinkRange) => {
    const title = await storage.titles.resolve(range.href, { fresh: true });
    const now = hover ? anchorLink(editor, hover.anchor) : caretLink(editor);
    if (!title || editor.isDestroyed || !now || now.href !== range.href) return !!title;
    replaceLinkText(editor.view, now.from, now.to, title);
    return true;
  };

  const caretCard = visibleCaret(caret, suppress);
  const card = form ? null : (hover ?? caretCard);
  const pending = isPending(editor, card);
  const anchor = useMemo<Anchor | null>(() => {
    if (form) return rangeAnchor(editor, form.from, form.to);
    if (hover) return hover.anchor;
    // oxlint-disable-next-line react/memo-dependencies -- deps chosen on purpose
    return caretCard ? rangeAnchor(editor, caretCard.from, caretCard.to) : null;
  }, [editor, form?.from, form?.to, hover?.anchor, caretCard?.from, caretCard?.to, entriesKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const onClose = (reason: "escape" | "outside") => {
    if (form) return closeForm(reason === "escape");
    if (reason === "escape") {
      // oxlint-disable-next-line react/immutability -- a ref, written in a handler
      dismissed.current = hover?.anchor ?? null;
      if (caretCard) setSuppress(caretCard.to);
    }
    setHover(null);
  };

  if (!form && !card) return null;
  return (
    <Popover open anchor={anchor} placement="bottom-start" gap={6} onClose={onClose} {...popoverChrome(form)}>
      {form ? (
        <LinkForm key={`${form.existing}:${form.href}:${!!form.refused}`} value={form} services={ctx.services} onApply={apply} onCancel={() => closeForm(true)} onRemove={() => unlink({ ...form, href: form.href, text: form.text })} fetchTitle={(h) => storage.titles.resolve(h)} />
      ) : card ? (
        <div onMouseEnter={keepOpen} onMouseLeave={() => hover && leave()}>
          <LinkCard
            link={card}
            pending={pending}
            editable={editor.isEditable}
            resolve={() => (hover ? anchorLink(editor, hover.anchor) : caretLink(editor))}
            onOpen={(href) => openHref(ctx.services, href, true)}
            onEdit={(l) => openEditor(l)}
            onRemove={unlink}
            onUseTitle={useTitle}
          />
        </div>
      ) : null}
    </Popover>
  );
}
