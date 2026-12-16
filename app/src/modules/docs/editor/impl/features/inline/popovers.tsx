// Lazy chunk: every inline popover. Node popovers anchor to the atom's live DOM; pickers anchor to the caret.
import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState, type ComponentType, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import type { Editor } from "@tiptap/core";
import { Check, Copy, Mail } from "lucide-react";
import { Popover, type Anchor } from "../../../ui/Popover";
import { MenuList, type MenuEntry } from "../../../ui/MenuList";
import { useLookup, prime } from "../../../views/cache";
import { kindGlyph } from "../../../views/inline";
import { keyLabel } from "../../../ui/keys";
import { COPY_FAILED, useCopyState } from "../../../clipboard";
import type { FeatureCtx } from "../types";
import type { EntityHit, PersonHit } from "../../../types";
import type { StatusTone } from "../../../../schema/types";
import { closePop, locate, popKey, setPopAttrs, type Pop, type PopAt, type PopKind } from "./state";
import { insertNode } from "./commands";
import { isIso, todayIso } from "./dates";
import { rememberEmoji, type Emoji } from "./emoji";
import { Avatar } from "./Avatar";
import { activateOnKeyDown, DatePicker } from "./DatePicker";
import { EmojiPicker } from "./EmojiPicker";
import { useShownFocus } from "./focus";
import "./popovers.css";

const Katex = lazy(() => import("../../../views/katex"));

interface PopProps {
  editor: Editor;
  ctx: FeatureCtx;
  at: PopAt;
}

const nodeEl = (editor: Editor, pos: number): Element | null => {
  const el = editor.view.nodeDOM(pos);
  return el instanceof Element ? el : null;
};

/** Esc returns to the text after the atom; a click elsewhere just closes. */
const onCloseFor = (editor: Editor, empty = () => false) => (reason: "escape" | "outside") =>
  closePop(editor, empty() ? "remove" : reason === "escape" ? "after" : "stay");

function NodePopover({ editor, at, label, className, onClose, children }: { editor: Editor; at: PopAt; label: string; className: string; onClose?: (r: "escape" | "outside") => void; children: ReactNode }) {
  const el = nodeEl(editor, at.pos);
  const inside = useMemo(() => [el], [el]);
  return (
    <Popover open anchor={el} placement="bottom-start" onClose={onClose ?? onCloseFor(editor)} inside={inside} role="dialog" label={label} className={`os-in-pop ${className}`}>
      {children}
    </Popover>
  );
}

/* Person card (mention click; read-only too) */

/** By id (searchPeople matches a person's id exactly); a mention without one names nobody, so nothing is looked up. */
async function findPerson(ctx: FeatureCtx, id: string): Promise<PersonHit | null> {
  const hits = await ctx.services.searchPeople(id);
  return hits.find((h) => h.id.toLowerCase() === id) ?? null;
}

function usePerson(ctx: FeatureCtx, id: string | null): PersonHit | null {
  const key = id ? `person:${id}` : null;
  const entry = useLookup<PersonHit | null>(key, id ? () => findPerson(ctx, id) : null);
  return entry?.state === "done" ? entry.value : null;
}

/** The person's current name and address come from the lookup; a stored address is never shown (API.md §8). */
const personName = (person: PersonHit | null, label: string | null): string => person?.name || label || "Unknown person";

function PersonActions({ email }: { email: string }) {
  const [state, copy] = useCopyState(1600);
  return (
    <div className="os-in-actions" onKeyDown={activateOnKeyDown}>
      <button type="button" className="os-ib" onClick={() => copy(email)}>
        {state === "copied" ? <Check size={14} /> : <Copy size={14} />}
        <span aria-live="polite">{state === "copied" ? "Copied" : state === "failed" ? COPY_FAILED : "Copy email"}</span>
      </button>
      <a className="os-ib" href={`mailto:${email}`}>
        <Mail size={14} />
        Email
      </a>
    </div>
  );
}

function PersonCard({ editor, ctx, at }: PopProps) {
  const a = at.node!.attrs as { id: string | null; label: string | null };
  const person = usePerson(ctx, a.id);
  const email = person?.email ?? "";
  const name = personName(person, a.label);
  return (
    <NodePopover editor={editor} at={at} label={name} className="os-in-card" onClose={() => closePop(editor, "stay")}>
      <div className="os-in-person">
        <Avatar name={name} src={person?.avatar} size={36} />
        <div className="os-in-person-text">
          <div className="os-in-person-name">{name}</div>
          {email ? <div className="os-in-person-mail">{email}</div> : null}
        </div>
      </div>
      {email ? <PersonActions email={email} /> : null}
    </NodePopover>
  );
}

/* Date */

function DatePop({ editor, at }: PopProps) {
  const raw = at.node!.attrs.date;
  const value = isIso(raw) ? raw : todayIso();
  return (
    <NodePopover editor={editor} at={at} label="Choose a date" className="os-in-datepop">
      <DatePicker value={value} onCursor={at.passive ? (iso) => setPopAttrs(editor, { date: iso }) : undefined} onPick={(iso) => closePop(editor, "after", { date: iso })} />
    </NodePopover>
  );
}

/* Status */

const TONES: { tone: StatusTone; label: string }[] = [
  { tone: "neutral", label: "Grey" },
  { tone: "info", label: "Blue" },
  { tone: "success", label: "Green" },
  { tone: "warning", label: "Yellow" },
  { tone: "error", label: "Red" },
  { tone: "discovery", label: "Purple" },
];

/** The doc content palette lives on `.os-doc`; the portaled popover borrows the purple from the chip. */
const paletteOf = (el: Element | null): CSSProperties | undefined => {
  const purple = el ? getComputedStyle(el).getPropertyValue("--doc-c-purple").trim() : "";
  return purple ? ({ "--doc-c-purple": purple } as CSSProperties) : undefined;
};

function ToneGroup({ tone, onTone, onDone, style }: { tone: StatusTone; onTone(t: StatusTone): void; onDone(): void; style?: CSSProperties }) {
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const dir = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (e.key === "Enter") {
      e.preventDefault();
      onDone();
    }
    if (!dir) return;
    e.preventDefault();
    const i = (TONES.findIndex((t) => t.tone === tone) + dir + TONES.length) % TONES.length;
    onTone(TONES[i]!.tone);
    e.currentTarget.querySelector<HTMLElement>(`[data-tone="${TONES[i]!.tone}"]`)?.focus();
  };
  return (
    <div role="radiogroup" aria-label="Colour" className="os-in-tones" style={style} onKeyDown={onKey}>
      {TONES.map((t) => (
        <button key={t.tone} type="button" role="radio" aria-checked={t.tone === tone} tabIndex={t.tone === tone ? 0 : -1} data-tone={t.tone} className="os-in-tone" onClick={() => onTone(t.tone)}>
          <span className="os-in-tone-dot" aria-hidden="true" />
          {t.label}
        </button>
      ))}
    </div>
  );
}

function StatusPop({ editor, at }: PopProps) {
  const a = at.node!.attrs as { text: string; tone: StatusTone };
  const [text, setText] = useState(a.text ?? "");
  const field = useRef<HTMLInputElement>(null);
  useShownFocus(() => field.current, []);
  const empty = () => !!at.isNew && !text.trim();
  const done = () => closePop(editor, empty() ? "remove" : "after");
  return (
    <NodePopover editor={editor} at={at} label="Edit status" className="os-in-status" onClose={onCloseFor(editor, empty)}>
      <input
        ref={field}
        className="os-field"
        aria-label="Status text"
        placeholder="Status, e.g. In progress"
        maxLength={64}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setPopAttrs(editor, { text: e.target.value });
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          done();
        }}
      />
      <ToneGroup tone={a.tone} onTone={(tone) => setPopAttrs(editor, { tone })} onDone={done} style={paletteOf(nodeEl(editor, at.pos))} />
    </NodePopover>
  );
}

/* Inline math */

function MathPop({ editor, at }: PopProps) {
  const orig = String(at.node!.attrs.latex ?? "");
  const [tex, setTex] = useState(orig);
  const field = useRef<HTMLTextAreaElement>(null);
  useShownFocus(() => field.current, []);
  const save = (mode: "after" | "stay") => closePop(editor, at.isNew && !tex.trim() ? "remove" : mode, tex === orig ? undefined : { latex: tex });
  const cancel = () => closePop(editor, at.isNew && !orig.trim() ? "remove" : "after");
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter" || e.shiftKey) return;
    e.preventDefault();
    save("after");
  };
  return (
    <NodePopover editor={editor} at={at} label="Edit math" className="os-in-math" onClose={(r) => (r === "escape" ? cancel() : save("stay"))}>
      <textarea ref={field} className="os-field os-in-tex" aria-label="LaTeX" placeholder="x^2 + y^2 = r^2" spellCheck={false} rows={2} maxLength={4000} value={tex} onChange={(e) => setTex(e.target.value)} onKeyDown={onKey} />
      <div className="os-in-preview" aria-label="Preview">
        {tex.trim() ? (
          <Suspense fallback={<span className="os-math-src">{tex}</span>}>
            <Katex tex={tex} display={false} />
          </Suspense>
        ) : (
          <span className="os-in-hint">Preview</span>
        )}
      </div>
      <div className="os-in-foot" onKeyDown={activateOnKeyDown}>
        <span className="os-in-hint">{keyLabel("Enter")} save · {keyLabel("Shift-Enter")} new line · Esc cancel</span>
        <button type="button" className="os-in-textbtn" onClick={() => save("after")}>
          Done
        </button>
      </div>
    </NodePopover>
  );
}

/* Pickers anchored to the caret: records and emoji */

function useCaretAnchor(editor: Editor): Anchor {
  return useMemo(
    () => () => {
      if (editor.isDestroyed) return null;
      const c = editor.view.coordsAtPos(editor.state.selection.from);
      return new DOMRect(c.left, c.top, 0, c.bottom - c.top);
    },
    [editor],
  );
}

function insertAndClose(editor: Editor, name: string, attrs: Record<string, unknown>, space: boolean) {
  editor
    .chain()
    .focus()
    .command(({ tr }) => {
      insertNode(tr, name, attrs, space);
      tr.setMeta(popKey, null);
      return true;
    })
    .run();
}

function CaretPopover({ editor, label, className, children }: { editor: Editor; label: string; className: string; children: ReactNode }) {
  const anchor = useCaretAnchor(editor);
  return (
    <Popover open anchor={anchor} placement="bottom-start" onClose={onCloseFor(editor)} role="dialog" label={label} className={`os-in-pop ${className}`}>
      {children}
    </Popover>
  );
}

function useEntitySearch(ctx: FeatureCtx, q: string) {
  const [res, setRes] = useState<{ q: string; hits: EntityHit[]; failed: boolean }>({ q: "", hits: [], failed: false });
  const t = q.trim();
  useEffect(() => {
    if (!t) return;
    let live = true;
    const timer = setTimeout(() => {
      (ctx.services.searchEntities?.(t) ?? Promise.resolve([])).then(
        (hits) => live && setRes({ q: t, hits: Array.isArray(hits) ? hits : [], failed: false }),
        () => live && setRes({ q: t, hits: [], failed: true }),
      );
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [ctx, t]);
  return { hits: t ? res.hits : [], pending: !!t && res.q !== t, failed: res.q === t && res.failed };
}

function entityEmpty(q: string, s: { pending: boolean; failed: boolean }): string {
  if (!q.trim()) return "Type to search records";
  return s.pending ? "Searching…" : s.failed ? "Couldn't search records" : `No records match “${q.trim()}”`;
}

function EntityPicker({ editor, ctx }: PopProps) {
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const id = useId();
  const s = useEntitySearch(ctx, q);
  const field = useRef<HTMLInputElement>(null);
  useShownFocus(() => field.current, []);
  const items: MenuEntry[] = s.hits.map((h) => {
    const Glyph = kindGlyph(h.kind);
    return { key: `${h.kind}:${h.id}`, label: h.title, text: h.title, detail: h.subtitle ?? h.kind, icon: <Glyph size={16} /> };
  });
  const pick = (i: number) => {
    const h = s.hits[i];
    if (!h) return;
    prime(`entity:${h.kind}:${h.id}`, async () => ({ title: h.title, subtitle: h.subtitle }));
    insertAndClose(editor, "entityLink", { kind: h.kind, id: h.id, label: h.title.slice(0, 200) }, true);
  };
  const onKey = (e: KeyboardEvent) => {
    const dir = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (dir && items.length) setActive((active + dir + items.length) % items.length);
    if (e.key === "Enter") pick(active);
    if (dir || e.key === "Enter") e.preventDefault();
  };
  return (
    <CaretPopover editor={editor} label="Link a record" className="os-in-picker">
      <input
        ref={field}
        className="os-field"
        role="combobox"
        aria-label="Search records"
        aria-expanded="true"
        aria-controls={id}
        aria-activedescendant={items[active] ? `${id}-${active}` : undefined}
        placeholder="Search parts, orders, sites…"
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setActive(0);
        }}
        onKeyDown={onKey}
      />
      <MenuList id={id} items={items} active={Math.min(active, Math.max(0, items.length - 1))} onActive={setActive} onPick={(_it, i) => pick(i)} label="Records" empty={entityEmpty(q, s)} />
    </CaretPopover>
  );
}

function EmojiPop({ editor }: PopProps) {
  const pick = (e: Emoji) => {
    rememberEmoji(e);
    insertAndClose(editor, "emoji", { char: e.char, name: e.name }, false);
  };
  return (
    <CaretPopover editor={editor} label="Insert emoji" className="os-in-emojipop">
      <EmojiPicker onPick={pick} />
    </CaretPopover>
  );
}

const VIEWS: Record<PopKind, ComponentType<PopProps>> = {
  person: PersonCard,
  date: DatePop,
  status: StatusPop,
  math: MathPop,
  entity: EntityPicker,
  emoji: EmojiPop,
};

/** Read-only viewers get the person card only. */
const usable = (editor: Editor, at: PopAt) => at.kind === "person" || editor.isEditable;

export default function Popovers({ editor, ctx, pop }: { editor: Editor; ctx: FeatureCtx; pop: Pop }) {
  const at = locate(editor.state, pop);
  if (!at || !usable(editor, at)) return null;
  const View = VIEWS[at.kind];
  return <View key={at.kind} editor={editor} ctx={ctx} at={at} />;
}
