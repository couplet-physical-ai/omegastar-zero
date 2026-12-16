// Panel popover (click the glyph or kind word, or Mod-Alt-o): switch the kind, use an emoji as the glyph, remove the panel.
import { useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { Editor } from "@tiptap/core";
import { Trash2 } from "lucide-react";
import { Popover } from "../../../ui/Popover";
import { MenuList, type MenuEntry } from "../../../ui/MenuList";
import { PANEL_META } from "../../../views/blocks";
import type { PanelKind } from "../../../../schema/types";
import { unwrapBlock } from "./commands";
import { paletteStyle, refocus, useFocusSoon, type Located } from "./live";

const KINDS = Object.keys(PANEL_META) as PanelKind[];
const QUICK = ["📌", "💡", "⚠️", "✅", "❌", "🚀", "🔥", "📝", "🎯", "🔒", "⏳", "❓"];
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;

/** A usable panel emoji: something pictographic, at most 32 characters. */
export function cleanEmoji(raw: string): string | null {
  const v = raw.trim();
  return v && v.length <= 32 && EMOJI.test(v) ? v : null;
}

function kindEntry(kind: PanelKind, current: PanelKind): MenuEntry {
  const { label, Icon } = Object.hasOwn(PANEL_META, kind) ? PANEL_META[kind] : PANEL_META.info;
  return {
    key: kind,
    text: label,
    label: <span className="os-rich-kind" data-kind={kind}>{label}</span>,
    icon: <span className="os-rich-kind" data-kind={kind}><Icon size={15} /></span>,
    checked: current === kind,
  };
}

function EmojiRow({ current, apply }: { current: string | null; apply: (emoji: string | null) => void }) {
  const [draft, setDraft] = useState("");
  const bad = !!draft.trim() && !cleanEmoji(draft);
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const v = cleanEmoji(draft);
    if (v) apply(v);
  };
  return (
    <div className="os-rich-section" role="group" aria-label="Emoji instead of the icon">
      <div className="os-rich-caption">Emoji instead of the icon</div>
      <div className="os-rich-emoji">
        {QUICK.map((e) => (
          <button key={e} type="button" className="os-swatch" aria-pressed={current === e} aria-label={`Use ${e}`} onClick={() => apply(e)}>
            {e}
          </button>
        ))}
      </div>
      <div className="os-rich-row">
        <input className="os-field" value={draft} maxLength={32} placeholder="Paste any emoji, then Enter" aria-label="Panel emoji" aria-invalid={bad || undefined} onChange={(e) => setDraft(e.target.value)} onKeyDown={onKey} />
        {current ? (
          <button type="button" className="os-ib" onClick={() => apply(null)}>
            Use icon
          </button>
        ) : null}
      </div>
      {bad ? <div className="os-rich-hint">That is not an emoji</div> : null}
    </div>
  );
}

/** A single menu-styled action button (keeps its own tab stop, unlike a one-item MenuList). */
export function ActionItem({ icon, label, danger, onClick }: { icon: ReactNode; label: string; danger?: boolean; onClick(): void }) {
  return (
    <button type="button" className={`os-menu-item os-rich-action${danger ? " is-danger" : ""}`} onClick={onClick}>
      <span className="os-menu-icon" aria-hidden="true">{icon}</span>
      <span className="os-menu-text"><span className="os-menu-label">{label}</span></span>
    </button>
  );
}

/** The panel head is `display: contents` (no box), so the popover anchors to the kind word. */
export function PanelMenu({ editor, anchor, target, onClose }: { editor: Editor; anchor: HTMLElement; target: Located; onClose(): void }) {
  const [active, setActive] = useState(() => Math.max(0, KINDS.indexOf(target.node.attrs.kind as PanelKind)));
  const kind = target.node.attrs.kind as PanelKind;
  const items = useMemo(() => KINDS.map((k) => kindEntry(k, kind)), [kind]);
  const box = useRef<HTMLDivElement>(null);
  useFocusSoon(() => box.current?.querySelector<HTMLElement>('[role="menuitemradio"][tabindex="0"]'));
  const done = () => {
    onClose();
    refocus(editor);
  };
  const setAttrs = (attrs: Record<string, unknown>) => {
    editor.view.dispatch(editor.state.tr.setNodeMarkup(target.pos, undefined, { ...target.node.attrs, ...attrs }));
    done();
  };
  const remove = () => {
    editor.view.dispatch(unwrapBlock(editor.state.tr, target.pos));
    done();
  };
  return (
    <Popover open anchor={anchor.querySelector(".os-panel-label") ?? anchor} placement="bottom-start" onClose={done} inside={[anchor]} className="os-rich-pop" label="Panel options" style={paletteStyle(editor)}>
      <div ref={box}>
        <MenuList items={items} active={active} onActive={setActive} onPick={(it) => setAttrs({ kind: it.key })} label="Panel type" focusable />
      </div>
      <div className="os-menu-sep" role="separator" />
      <EmojiRow current={(target.node.attrs.emoji as string | null) ?? null} apply={(emoji) => setAttrs({ emoji })} />
      <div className="os-menu-sep" role="separator" />
      <ActionItem icon={<Trash2 size={15} />} label="Remove panel" danger onClick={remove} />
    </Popover>
  );
}
