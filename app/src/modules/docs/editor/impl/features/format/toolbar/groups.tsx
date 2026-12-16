// The toolbar's groups (history, text style, marks, colour, lists, alignment, link, insert) as small components.
import { useState, type CSSProperties } from "react";
import type { Editor } from "@tiptap/core";
import { Ellipsis, IndentDecrease, IndentIncrease, Link, Plus, Redo2, Undo2 } from "lucide-react";
import { indent, setHighlight, setTextColor } from "../actions";
import type { FormatStorage } from "../extension";
import type { FormatState } from "../state";
import { ColorPicker, paletteVars, type ColorKind } from "../ui/ColorPicker";
import { MarkButton, MARK_BUTTONS } from "../ui/marks";
import { MenuButton, PickMenu, type PickItem } from "../ui/menus";
import { tipProps } from "../ui/tips";
import { ALIGNS, alignIcon, availableInserts, BLOCKS, blockLabel, hintOf, LISTS, MORE_MARKS, runInsert, type ToggleSpec } from "./specs";

export type MenuId = "block" | "marks" | "color" | "align" | "insert" | "more";

export interface GroupProps {
  editor: Editor;
  storage: FormatStorage;
  f: FormatState;
  menu: MenuId | null;
  setMenu(m: MenuId | null): void;
}

const keep = (e: { preventDefault(): void }) => e.preventDefault();

function IconButton({ label, shortcut, icon: Icon, pressed, disabled, onClick }: { label: string; shortcut?: string; icon: ToggleSpec["icon"]; pressed?: boolean; disabled?: boolean; onClick(): void }) {
  return (
    <button type="button" className="os-ib" data-tb-item="" aria-pressed={pressed} disabled={disabled} onMouseDown={keep} onClick={onClick} {...tipProps(label, shortcut)}>
      <Icon size={16} strokeWidth={2} aria-hidden="true" />
    </button>
  );
}

const opener = (p: GroupProps, id: MenuId) => (open: boolean) => p.setMenu(open ? id : null);
const done = (p: GroupProps, fn: () => unknown) => () => {
  p.setMenu(null);
  fn();
};

export function HistoryGroup({ editor, f }: GroupProps) {
  return (
    <>
      <IconButton label="Undo" shortcut="undo" icon={Undo2} disabled={!f.canUndo} onClick={() => editor.chain().focus().undo().run()} />
      <IconButton label="Redo" shortcut="redo" icon={Redo2} disabled={!f.canRedo} onClick={() => editor.chain().focus().redo().run()} />
    </>
  );
}

export const blockItems = (p: GroupProps): PickItem[] =>
  BLOCKS.map((b) => ({ key: b.id, label: <span className={`os-fmt-bt os-fmt-bt-${b.id}`}>{b.label}</span>, text: b.label, hint: hintOf(b.shortcut), checked: p.f.block === b.id, run: done(p, () => b.run(p.editor)) }));

export function BlockGroup(p: GroupProps) {
  const items = blockItems(p);
  const current = Math.max(0, BLOCKS.findIndex((b) => b.id === p.f.block));
  return (
    <MenuButton label="Text style" name={`${blockLabel(p.f.block)}, text style`} open={p.menu === "block"} onOpen={opener(p, "block")} className="os-fmt-blockbtn" disabled={p.f.block === "other"} face={<span className="os-fmt-bt-label">{blockLabel(p.f.block)}</span>}>
      <PickMenu items={items} label="Text style" initial={current} />
    </MenuButton>
  );
}

export const toggleItems = (p: GroupProps, specs: ToggleSpec[], group?: string): PickItem[] =>
  specs.map((s) => ({ key: s.id, label: s.label, icon: <s.icon size={16} strokeWidth={2} />, hint: hintOf(s.shortcut), group, checked: s.id === "clear" ? undefined : s.active(p.f), run: done(p, () => s.run(p.editor)) }));

export function MarksGroup(p: GroupProps) {
  return (
    <>
      {MARK_BUTTONS.map((m) => <MarkButton key={m.id} editor={p.editor} spec={m} pressed={p.f.marks[m.id]} disabled={p.f.inCode} />)}
      <MenuButton label="More formatting" open={p.menu === "marks"} onOpen={opener(p, "marks")} chevron={false} disabled={p.f.inCode} face={<Ellipsis size={16} strokeWidth={2} aria-hidden="true" />}>
        <PickMenu items={toggleItems(p, MORE_MARKS)} label="More formatting" />
      </MenuButton>
    </>
  );
}

export function pickColor(p: GroupProps, kind: ColorKind, color: FormatState["color"]) {
  p.setMenu(null);
  if (kind === "text") {
    setTextColor(p.editor, color);
    p.storage.color = color;
    return;
  }
  setHighlight(p.editor, color);
  if (color) p.storage.highlight = color;
}

export function ColorGroup(p: GroupProps) {
  const [vars] = useState(() => paletteVars(p.editor));
  const face: CSSProperties = { ...vars };
  if (p.f.color) face.color = `var(--doc-c-${p.f.color})`;
  if (p.f.highlight) (face as Record<string, string>)["--sw"] = `var(--doc-c-${p.f.highlight})`;
  return (
    <MenuButton label="Text colour and highlight" open={p.menu === "color"} onOpen={opener(p, "color")} disabled={p.f.inCode} face={<span className="os-fmt-a" style={face} data-hl={p.f.highlight ? "" : undefined}>A</span>}>
      <ColorPicker editor={p.editor} text={p.f.color} highlight={p.f.highlight} onPick={(k, c) => pickColor(p, k, c)} />
    </MenuButton>
  );
}

export function ListsGroup(p: GroupProps) {
  return (
    <>
      {LISTS.map((l) => <IconButton key={l.id} label={l.label} shortcut={l.shortcut} icon={l.icon} pressed={l.active(p.f)} onClick={() => l.run(p.editor)} />)}
    </>
  );
}

export function AlignGroup(p: GroupProps) {
  const Icon = alignIcon(p.f.align);
  return (
    <>
      {/* oxlint-disable-next-line react/static-components -- picks an existing icon component, defines none */}
      <MenuButton label="Alignment" open={p.menu === "align"} onOpen={opener(p, "align")} face={<Icon size={16} strokeWidth={2} aria-hidden="true" />}>
        <PickMenu items={toggleItems(p, ALIGNS)} label="Alignment" initial={Math.max(0, ALIGNS.findIndex((a) => a.active(p.f)))} />
      </MenuButton>
      <IconButton label="Indent" shortcut="indent" icon={IndentIncrease} disabled={!p.f.canIndent} onClick={() => indent(p.editor, 1)} />
      <IconButton label="Outdent" shortcut="outdent" icon={IndentDecrease} disabled={!p.f.canOutdent} onClick={() => indent(p.editor, -1)} />
    </>
  );
}

export function LinkGroup(p: GroupProps) {
  return <IconButton label="Link" shortcut="link" icon={Link} pressed={p.f.marks.link} onClick={() => p.storage.openLink?.()} />;
}

export const insertItems = (p: GroupProps): PickItem[] =>
  availableInserts(p.editor).map((i) => ({ key: i.id, label: i.label, icon: <i.icon size={16} strokeWidth={2} />, hint: hintOf(i.shortcut), group: i.group, run: done(p, () => runInsert(p.editor, p.storage, i)) }));

export function InsertGroup(p: GroupProps) {
  return (
    <MenuButton label="Insert" open={p.menu === "insert"} onOpen={opener(p, "insert")} className="os-fmt-labelled" face={<><Plus size={16} strokeWidth={2} aria-hidden="true" /><span>Insert</span></>}>
      {p.menu === "insert" ? <PickMenu items={insertItems(p)} label="Insert" /> : null}
    </MenuButton>
  );
}
