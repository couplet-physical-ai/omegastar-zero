// Code block popover (click the header label, or Mod-Alt-o): title and a searchable language list.
import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { Editor } from "@tiptap/core";
import { Popover } from "../../../ui/Popover";
import { MenuList, step, type MenuEntry } from "../../../ui/MenuList";
import { fuzzyFilter } from "../../../ui/fuzzy";
import { canonicalLanguage, CODE_LANGUAGES, languageTerms } from "./languages";
import { refocus, useFocusSoon, type Located } from "./live";

interface LangItem extends MenuEntry {
  id: string | null;
  terms: string[];
}

const ALL: LangItem[] = [
  { key: "plain", id: null, label: "Plain text", terms: ["Plain text", "text", "none"] },
  ...CODE_LANGUAGES.map(([id, label]) => ({ key: id, id, label, terms: languageTerms(id, label) })),
];

/** Languages matching `query`, with the current one checked (an unknown stored id shows first). */
export function languageItems(query: string, current: string | null): LangItem[] {
  const known = ALL.some((l) => l.id === current);
  const base = current && !known ? [{ key: current, id: current, label: current, terms: [current] }, ...ALL] : ALL;
  return fuzzyFilter(query, base, (l) => l.terms).map((l) => ({ ...l, checked: l.id === current }));
}

function TitleField({ value, onChange, onDone }: { value: string; onChange(v: string): void; onDone(): void }) {
  return (
    <label className="os-rich-field">
      <span className="os-rich-caption">Title</span>
      <input className="os-field" value={value} maxLength={200} placeholder="main.rs, setup.sh…" onChange={(e) => onChange(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), onDone())} />
    </label>
  );
}

export function CodeMenu({ editor, anchor, target, onClose }: { editor: Editor; anchor: HTMLElement; target: Located; onClose(): void }) {
  const current = (target.node.attrs.language as string | null) ?? null;
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  useFocusSoon(() => search.current);
  const items = useMemo(() => languageItems(query, current), [query, current]);
  const [active, setActive] = useState(() => Math.max(0, items.findIndex((i) => i.checked)));
  const done = () => {
    onClose();
    refocus(editor);
  };
  const set = (attrs: Record<string, unknown>) => {
    const node = editor.state.doc.nodeAt(target.pos);
    if (node?.type.name === "codeBlock") editor.view.dispatch(editor.state.tr.setNodeMarkup(target.pos, undefined, { ...node.attrs, ...attrs }));
  };
  const pick = (it: MenuEntry) => {
    set({ language: canonicalLanguage((it as LangItem).id) });
    done();
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive(step(items, active, e.key === "ArrowDown" ? 1 : -1));
    } else if (e.key === "Enter" && items[active]) {
      e.preventDefault();
      pick(items[active]);
    }
  };
  return (
    <Popover open anchor={anchor} placement="bottom-start" onClose={done} inside={[anchor]} className="os-rich-pop os-rich-code" label="Code block options" fitHeight>
      <TitleField value={(target.node.attrs.title as string | null) ?? ""} onChange={(v) => set({ title: v || null })} onDone={done} />
      <label className="os-rich-field">
        <span className="os-rich-caption">Language</span>
        <input
          ref={search}
          className="os-field"
          value={query}
          placeholder="Search languages"
          role="combobox"
          aria-expanded="true"
          aria-controls="os-rich-langs"
          aria-activedescendant={items[active] ? `os-rich-langs-${active}` : undefined}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={onKey}
        />
      </label>
      <MenuList id="os-rich-langs" items={items} active={active} onActive={setActive} onPick={pick} label="Languages" empty="No language matches" className="os-rich-langs" />
    </Popover>
  );
}
