// The fixed toolbar, portaled into the host's slot: role="toolbar" with one roving tab stop (arrows, Home/End),
// Alt-F10 from the text enters it and Esc returns. Groups that do not fit move into "More" (no scrollbar).
import { useEffect, useLayoutEffect, useRef, useState, type ComponentType, type KeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/core";
import { Baseline, Ellipsis, GripVertical, Link, Redo2, Undo2 } from "lucide-react";
import { bus } from "../../blocks/bus";
import { isMobileApp } from "../../../../../host/platform";
import { formatStorage } from "../extension";
import { useFormat } from "../state";
import { ColorPicker } from "../ui/ColorPicker";
import { MARK_BUTTONS } from "../ui/marks";
import { MenuButton, PickMenu, type PickItem } from "../ui/menus";
import { TipLayer } from "../ui/tips";
import {
  AlignGroup, BlockGroup, blockItems, ColorGroup, HistoryGroup, InsertGroup, insertItems, LinkGroup, ListsGroup, MarksGroup, pickColor,
  toggleItems, type GroupProps, type MenuId,
} from "./groups";
import { GROUPS, useOverflow, type GroupId } from "./overflow";
import { ALIGNS, hintOf, LISTS, MORE_MARKS, type ToggleSpec } from "./specs";

const RENDER: Record<GroupId, ComponentType<GroupProps>> = {
  history: HistoryGroup, block: BlockGroup, marks: MarksGroup, color: ColorGroup, lists: ListsGroup, align: AlignGroup, link: LinkGroup, insert: InsertGroup,
};

const ITEMS = "[data-tb-item]:not(:disabled)";

function markToggles(): ToggleSpec[] {
  return MARK_BUTTONS.map((m) => ({ id: m.id, label: m.label, icon: m.icon, shortcut: m.shortcut, active: (f) => f.marks[m.id], run: m.run }));
}

/** Overflowed groups as one flat menu (colour opens its picker in place). */
function moreItems(p: GroupProps, hidden: Set<GroupId>, showColors: () => void): PickItem[] {
  const out: PickItem[] = [];
  const undo: ToggleSpec = { id: "undo", label: "Undo", icon: Undo2, shortcut: "undo", active: () => false, run: (e: Editor) => e.chain().focus().undo().run() };
  const redo: ToggleSpec = { id: "redo", label: "Redo", icon: Redo2, shortcut: "redo", active: () => false, run: (e: Editor) => e.chain().focus().redo().run() };
  const can = [p.f.canUndo, p.f.canRedo];
  if (hidden.has("history")) out.push(...toggleItems(p, [undo, redo], "Edit").map((i, k) => ({ ...i, checked: undefined, disabled: !can[k] })));
  if (hidden.has("block")) out.push(...blockItems(p).map((i) => ({ ...i, group: "Text style" })));
  if (hidden.has("marks")) out.push(...toggleItems(p, [...markToggles(), ...MORE_MARKS], "Text"));
  if (hidden.has("color")) out.push({ key: "color", label: "Text colour and highlight…", icon: <Baseline size={16} strokeWidth={2} />, group: "Text", run: showColors });
  if (hidden.has("lists")) out.push(...toggleItems(p, LISTS, "Lists"));
  if (hidden.has("align")) out.push(...toggleItems(p, ALIGNS, "Alignment"));
  const link = () => {
    p.setMenu(null);
    p.storage.openLink?.();
  };
  if (hidden.has("link")) out.push({ key: "link", label: "Link…", icon: <Link size={16} strokeWidth={2} />, hint: hintOf("link"), group: "Insert", run: link });
  if (hidden.has("insert")) out.push(...insertItems(p).map((i) => ({ ...i, group: `Insert: ${String(i.group).toLowerCase()}` })));
  // A narrow page has no gutter for the block handle: its menu (turn into, duplicate, move, delete) opens from here.
  const blockMenu = () => {
    p.setMenu(null);
    bus(p.editor).openBlockMenu?.();
  };
  out.push({ key: "blockMenu", label: "Block actions…", icon: <GripVertical size={16} strokeWidth={2} />, hint: hintOf("blockMenu"), group: "Block", run: blockMenu });
  return out;
}

function MoreMenu({ p, hidden }: { p: GroupProps; hidden: Set<GroupId> }) {
  const [colors, setColors] = useState(false);
  const open = p.menu === "more";
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes
    if (!open) setColors(false);
  }, [open]);
  return (
    <MenuButton label="More" open={open} onOpen={(o) => p.setMenu(o ? "more" : null)} chevron={false} placement="bottom-end" face={<Ellipsis size={16} strokeWidth={2} aria-hidden="true" />}>
      {!open ? null : colors ? (
        <ColorPicker editor={p.editor} text={p.f.color} highlight={p.f.highlight} onPick={(k, c) => pickColor(p, k, c)} />
      ) : (
        <PickMenu items={moreItems(p, hidden, () => setColors(true))} label="More" />
      )}
    </MenuButton>
  );
}

function useRoving(row: RefObject<HTMLDivElement | null>) {
  const current = useRef(0);
  useLayoutEffect(() => {
    const items = row.current ? [...row.current.querySelectorAll<HTMLElement>(ITEMS)] : [];
    if (current.current >= items.length) current.current = 0;
    items.forEach((el, i) => (el.tabIndex = i === current.current ? 0 : -1));
  });
  const focusAt = (i: number) => {
    const items = row.current ? [...row.current.querySelectorAll<HTMLElement>(ITEMS)] : [];
    if (!items.length) return false;
    current.current = (i + items.length) % items.length;
    items.forEach((el, k) => (el.tabIndex = k === current.current ? 0 : -1));
    items[current.current]!.focus();
    return true;
  };
  const indexOf = (el: Element | null) => (row.current ? [...row.current.querySelectorAll(ITEMS)].indexOf(el as Element) : -1);
  return { current, focusAt, indexOf };
}

const MOVES: Record<string, (i: number, n: number) => number> = {
  ArrowRight: (i) => i + 1,
  ArrowLeft: (i) => i - 1,
  Home: () => 0,
  End: (_i, n) => n - 1,
};

export function Toolbar({ editor, slot }: { editor: Editor; slot: HTMLElement }) {
  const storage = formatStorage(editor);
  const f = useFormat(editor);
  const [menu, setMenu] = useState<MenuId | null>(null);
  const row = useRef<HTMLDivElement | null>(null);
  const [rowEl, setRowEl] = useState<HTMLDivElement | null>(null);
  const { hidden, measuring } = useOverflow(row, isMobileApp ? 48 : 0);
  const roving = useRoving(row);
  useEffect(() => {
    // oxlint-disable-next-line react/immutability -- tiptap storage is the editor's mutable object, not React state
    storage.focusToolbar = () => roving.focusAt(roving.current.current);
    return () => void (storage.focusToolbar = null);
  }, [storage, roving]);
  const onKey = (e: KeyboardEvent) => {
    const i = roving.indexOf(document.activeElement);
    if (i < 0) return;
    if (e.key === "Escape") {
      e.preventDefault();
      editor.commands.focus();
      return;
    }
    const move = MOVES[e.key];
    if (!move) return;
    e.preventDefault();
    roving.focusAt(move(i, row.current?.querySelectorAll(ITEMS).length ?? 0));
  };
  const p: GroupProps = { editor, storage, f, menu, setMenu };
  const shown = GROUPS.filter((g) => measuring || !hidden.has(g));
  const ref = (el: HTMLDivElement | null) => {
    row.current = el;
    setRowEl(el);
  };
  const toolbar = (
    <div ref={ref} className="os-tb os-fmt-tb" role="toolbar" aria-label="Formatting" aria-orientation="horizontal" aria-keyshortcuts="Alt+F10" onKeyDown={onKey}
      onFocus={(e) => {
        const i = roving.indexOf(e.target);
        // oxlint-disable-next-line react/immutability -- a ref, written in a handler
        if (i >= 0) roving.current.current = i;
      }}>
      {shown.map((g, i) => {
        const Group = RENDER[g];
        return (
          <div key={g} className="os-fmt-group" data-group={g}>
            {i > 0 ? <span className="os-tb-sep" aria-hidden="true" /> : null}
            <Group {...p} />
          </div>
        );
      })}
      {!measuring && hidden.size ? <MoreMenu p={p} hidden={hidden} /> : null}
      <TipLayer root={rowEl} />
    </div>
  );
  return createPortal(toolbar, slot);
}
