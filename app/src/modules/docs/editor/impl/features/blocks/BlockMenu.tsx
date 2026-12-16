// The block menu (grip click or Alt-Enter): Turn into ▸, Duplicate, Copy link to block, Move up/down, Delete.
// Read-only readers get Copy link only. Esc closes the submenu first, then the menu.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import {
  ArrowDown, ArrowUp, Check, ChevronRight, Code, Copy, Heading1, Heading2, Heading3, Info, Link, List, ListCollapse,
  ListOrdered, ListTodo, Pilcrow, Repeat2, TextQuote, Trash2,
} from "lucide-react";
import { MenuList, type MenuEntry } from "../../../ui/MenuList";
import { Popover, type Anchor } from "../../../ui/Popover";
import { keyLabel } from "../../../ui/keys";
import { shortcut } from "../../../ui/shortcuts";
import { firstTextblock, type BlockRef } from "./target";
import { EXTRA_KEYS } from "./keymap";
import { WRAPPERS, unwrapAt } from "./turnInto";
import { focusWhenVisible } from "./useEditorState";

interface TurnOption {
  key: string;
  label: string;
  type: string;
  attrs?: Record<string, unknown>;
  icon: ReactNode;
  shortcutId?: string;
}

const I = { size: 16, strokeWidth: 1.75, "aria-hidden": true } as const;

export const TURN_INTO: TurnOption[] = [
  { key: "paragraph", label: "Normal text", type: "paragraph", icon: <Pilcrow {...I} />, shortcutId: "p" },
  { key: "h1", label: "Heading 1", type: "heading", attrs: { level: 1 }, icon: <Heading1 {...I} />, shortcutId: "h1" },
  { key: "h2", label: "Heading 2", type: "heading", attrs: { level: 2 }, icon: <Heading2 {...I} />, shortcutId: "h2" },
  { key: "h3", label: "Heading 3", type: "heading", attrs: { level: 3 }, icon: <Heading3 {...I} />, shortcutId: "h3" },
  { key: "bulletList", label: "Bulleted list", type: "bulletList", icon: <List {...I} />, shortcutId: "bullets" },
  { key: "orderedList", label: "Numbered list", type: "orderedList", icon: <ListOrdered {...I} />, shortcutId: "numbers" },
  { key: "taskList", label: "Task list", type: "taskList", icon: <ListTodo {...I} />, shortcutId: "tasks" },
  { key: "blockquote", label: "Quote", type: "blockquote", icon: <TextQuote {...I} />, shortcutId: "quote" },
  { key: "codeBlock", label: "Code block", type: "codeBlock", icon: <Code {...I} />, shortcutId: "codeBlock" },
  { key: "panel", label: "Panel", type: "panel", icon: <Info {...I} /> },
  { key: "expand", label: "Expand", type: "expand", icon: <ListCollapse {...I} /> },
];

const ITEM_LIST: Record<string, string> = { taskItem: "taskList" };
const TURNABLE = new Set(["paragraph", "heading", "codeBlock", "listItem", "taskItem", "blockquote", "panel", "expand"]);

/** The Turn-into key that describes the block now (a list item reports its list). */
export function currentKind(editor: Editor, ref: BlockRef): string | null {
  const name = ref.node.type.name;
  if (name === "heading") return `h${ref.node.attrs.level}`;
  if (name === "listItem") return editor.state.doc.resolve(ref.pos).parent.type.name;
  return ITEM_LIST[name] ?? (TURNABLE.has(name) ? name : null);
}

const hintFor = (o: TurnOption) => {
  const k = o.shortcutId ? shortcut(o.shortcutId)?.keys[0] : undefined;
  return k ? keyLabel(k) : undefined;
};

/** Selects the text the conversion applies to: an item's own line, a wrapper's whole content. */
function selectFor(editor: Editor, ref: BlockRef): void {
  const doc = editor.state.doc;
  const first = firstTextblock(ref);
  if (first === null) return;
  const isItem = ref.node.type.name === "listItem" || ref.node.type.name === "taskItem";
  let end = first + doc.nodeAt(first)!.nodeSize - 1;
  if (!isItem && !ref.node.isTextblock) end = lastTextEnd(ref.node, ref.pos) ?? end;
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(doc, first + 1, end)));
}

function lastTextEnd(node: PMNode, pos: number): number | null {
  let end: number | null = null;
  node.descendants((n, p) => {
    if (n.isTextblock) end = pos + 1 + p + n.nodeSize - 1;
    return !n.isTextblock;
  });
  return end;
}

/** Focuses the active row once the popover is placed (hidden rows cannot take focus). */
function useFocusWhenShown(root: RefObject<HTMLElement | null>, index: () => number, when: boolean) {
  useEffect(() => (when ? focusWhenVisible(() => root.current?.querySelector<HTMLElement>(`[data-index="${index()}"]`)) : undefined), [root, index, when]);
}

export interface BlockMenuProps {
  editor: Editor;
  target: BlockRef;
  anchor: Anchor;
  readOnly: boolean;
  onClose(focusEditor: boolean): void;
  onCopyLink(): void;
}

type Action = "turn" | "duplicate" | "copyLink" | "moveUp" | "moveDown" | "delete";

function siblings(editor: Editor, ref: BlockRef): { first: boolean; last: boolean } {
  const $p = editor.state.doc.resolve(ref.pos);
  return { first: $p.index() === 0, last: $p.index() >= $p.parent.childCount - 1 };
}

function TurnHint({ now }: { now?: string }) {
  return (
    <span className="os-blk-sub">
      {now}
      <ChevronRight size={14} aria-hidden />
    </span>
  );
}

const COPY_LINK: MenuEntry = { key: "copyLink", label: "Copy link to block", icon: <Link {...I} /> };

function menuItems(editor: Editor, ref: BlockRef, readOnly: boolean): MenuEntry[] {
  if (readOnly) return [COPY_LINK];
  const kind = currentKind(editor, ref);
  const now = TURN_INTO.find((o) => o.key === kind)?.label;
  const { first, last } = siblings(editor, ref);
  const turn: MenuEntry = { key: "turn", label: "Turn into", icon: <Repeat2 {...I} />, disabled: !kind, hint: <TurnHint now={now} />, text: now ? `Turn into, now ${now}` : "Turn into" };
  return [
    turn,
    { key: "duplicate", label: "Duplicate", icon: <Copy {...I} />, hint: keyLabel(EXTRA_KEYS.duplicate) },
    COPY_LINK,
    { key: "moveUp", label: "Move up", icon: <ArrowUp {...I} />, hint: keyLabel(EXTRA_KEYS.moveUp), disabled: first },
    { key: "moveDown", label: "Move down", icon: <ArrowDown {...I} />, hint: keyLabel(EXTRA_KEYS.moveDown), disabled: last },
    { key: "delete", label: "Delete", icon: <Trash2 {...I} />, danger: true },
  ];
}

function turnItems(kind: string | null, editor: Editor): MenuEntry[] {
  return TURN_INTO.filter((o) => editor.schema.nodes[o.type]).map((o) => ({
    key: o.key,
    label: o.label,
    icon: o.icon,
    checked: o.key === kind,
    hint: o.key === kind ? <Check size={14} aria-hidden /> : hintFor(o),
  }));
}

export function BlockMenu({ editor, target, anchor, readOnly, onClose, onCopyLink }: BlockMenuProps) {
  const items = useMemo(() => menuItems(editor, target, readOnly), [editor, target, readOnly]);
  const kind = currentKind(editor, target);
  const [active, setActive] = useState(() => Math.max(0, items.findIndex((i) => !i.disabled)));
  const [sub, setSub] = useState(false);
  const [subActive, setSubActive] = useState(0);
  const [subEl, setSubEl] = useState<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const turnEl = () => listRef.current?.querySelector<HTMLElement>('[data-index="0"]') ?? null;
  // oxlint-disable-next-line react/memo-dependencies -- made once
  const turnRect = useCallback(() => turnEl()?.getBoundingClientRect() ?? null, []);
  const subRef = useRef<HTMLDivElement | null>(null);
  const activeRef = useRef({ main: active, sub: subActive });
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  activeRef.current = { main: active, sub: subActive };
  useFocusWhenShown(listRef, useCallback(() => activeRef.current.main, []), true);
  useFocusWhenShown(subRef, useCallback(() => activeRef.current.sub, []), sub);

  const openSub = () => {
    const list = turnItems(kind, editor);
    setSubActive(Math.max(0, list.findIndex((i) => i.checked)));
    setSub(true);
  };
  const closeSub = () => {
    setSub(false);
    turnEl()?.focus();
  };
  const run = (a: Action) => {
    if (a === "turn") return openSub();
    if (a === "copyLink") return onCopyLink();
    const c = editor.chain().focus();
    if (a === "duplicate") c.osDuplicateBlock(target.pos);
    if (a === "delete") c.osDeleteBlock(target.pos);
    if (a === "moveUp" || a === "moveDown") c.osMoveBlock(a === "moveUp" ? "up" : "down", target.pos);
    c.run();
    onClose(false);
  };
  const turn = (key: string) => {
    const o = TURN_INTO.find((x) => x.key === key);
    if (!o) return;
    selectFor(editor, target);
    const unwrap = WRAPPERS.has(target.node.type.name) && !WRAPPERS.has(o.type);
    const c = editor.chain().focus();
    if (unwrap) c.command(({ tr }) => unwrapAt(tr, target.pos));
    if (!unwrap || o.type !== "paragraph") c.osTurnInto(o.type, o.attrs);
    c.run();
    editor.commands.setTextSelection(editor.state.selection.to);
    onClose(false);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowRight" && items[active]?.key === "turn" && !items[active].disabled) {
      e.preventDefault();
      openSub();
    }
  };
  const subItems = sub ? turnItems(kind, editor) : [];
  return (
    <>
      <Popover open anchor={anchor} placement="bottom-start" onClose={(why) => (sub && why === "escape" ? closeSub() : onClose(why === "escape"))} inside={[subEl]} fitHeight className="os-blk-menu">
        <div ref={listRef} onKeyDown={onKey}>
          <MenuList items={items} active={active} onActive={setActive} onPick={(it) => run(it.key as Action)} label="Block actions" focusable />
        </div>
      </Popover>
      <Popover open={sub} anchor={turnRect} placement="right-start" gap={10} fitHeight className="os-blk-menu">
        <div
          ref={(el) => {
            subRef.current = el;
            setSubEl(el);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              closeSub();
            }
          }}
        >
          <MenuList items={subItems} active={subActive} onActive={setSubActive} onPick={(it) => turn(it.key)} label="Turn into" focusable />
        </div>
      </Popover>
    </>
  );
}
