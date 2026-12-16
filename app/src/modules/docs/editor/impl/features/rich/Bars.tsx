// Floating bars for the block around the selection: column layouts, and table of contents / child pages / include.
import type { Ref, ReactNode } from "react";
import type { Editor } from "@tiptap/core";
import type { Transaction } from "@tiptap/pm/state";
import { Columns2, Columns3, ExternalLink, FileInput, Rows3, type LucideIcon } from "lucide-react";
import { Popover } from "../../../ui/Popover";
import { isMac } from "../../../ui/keys";
import type { DocServices } from "../../../types";
import { activePreset, columnWidthsOf, PRESETS, presetWidths, setCount, setWidths, storedWidths, unwrapColumns } from "./columns";
import { RICH_KEYS } from "./keys";
import type { Located } from "./live";

interface BarProps {
  editor: Editor;
  target: Located;
  barRef: Ref<HTMLDivElement>;
  onDismiss(): void;
}

function IconBtn({ icon: Icon, label, pressed, onClick, children }: { icon?: LucideIcon; label: string; pressed?: boolean; onClick(): void; children?: ReactNode }) {
  return (
    <button type="button" className="os-ib" aria-label={label} title={label} aria-pressed={pressed} onClick={onClick}>
      {Icon ? <Icon size={15} aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

function Bar({ editor, target, barRef, onDismiss, label, children }: BarProps & { label: string; children: ReactNode }) {
  const anchor = editor.view.nodeDOM(target.pos);
  if (!(anchor instanceof HTMLElement)) return null;
  return (
    <Popover open anchor={anchor} placement="bottom-start" gap={6} onClose={(r) => r === "escape" && onDismiss()} className="os-rich-bar" label={label} bar>
      <div ref={barRef} className="os-tb" role="toolbar" aria-label={label} aria-keyshortcuts={ariaKeys(RICH_KEYS.options)}>
        {children}
      </div>
    </Popover>
  );
}

/** "Mod-Alt-o" → "Meta+Alt+O" / "Control+Alt+O" (aria-keyshortcuts syntax). */
export const ariaKeys = (binding: string): string =>
  binding
    .split("-")
    .map((k) => (k === "Mod" ? (isMac ? "Meta" : "Control") : k.length === 1 ? k.toUpperCase() : k))
    .join("+");

const run = (editor: Editor, fn: (tr: Transaction) => Transaction) => editor.view.dispatch(fn(editor.state.tr));

export function ColumnsBar(p: BarProps) {
  const { editor, target } = p;
  const n = (target.node.childCount === 3 ? 3 : 2) as 2 | 3;
  const preset = activePreset(n, columnWidthsOf(target.node));
  return (
    <Bar {...p} label="Column layout">
      <IconBtn icon={Columns2} label="Two columns" pressed={n === 2} onClick={() => run(editor, (tr) => setCount(tr, target.pos, target.node, 2))} />
      <IconBtn icon={Columns3} label="Three columns" pressed={n === 3} onClick={() => run(editor, (tr) => setCount(tr, target.pos, target.node, 3))} />
      <span className="os-tb-sep" role="separator" />
      {PRESETS[n].map((pr) => (
        <IconBtn key={pr.id} label={pr.label} pressed={preset === pr.id} onClick={() => run(editor, (tr) => setWidths(tr, target.pos, target.node, storedWidths(presetWidths(pr.ratio))))}>
          <span className="os-rich-ratio">{pr.ratio.join(":")}</span>
        </IconBtn>
      ))}
      <span className="os-tb-sep" role="separator" />
      <IconBtn icon={Rows3} label="Remove layout (keep the content)" onClick={() => run(editor, (tr) => unwrapColumns(tr, target.pos, target.node))} />
    </Bar>
  );
}

function Seg({ label, values, value, format, onPick }: { label: string; values: number[]; value: number; format(v: number): string; onPick(v: number): void }) {
  return (
    <div className="os-rich-seg" role="radiogroup" aria-label={label}>
      <span className="os-rich-caption">{label}</span>
      {values.map((v) => (
        <button key={v} type="button" role="radio" aria-checked={v === value} className="os-ib os-rich-segbtn" onClick={() => onPick(v)}>
          {format(v)}
        </button>
      ))}
    </div>
  );
}

const LEVELS = [1, 2, 3, 4, 5, 6];
const setAttrs = (editor: Editor, t: Located, attrs: Record<string, unknown>) =>
  run(editor, (tr) => tr.setNodeMarkup(t.pos, undefined, { ...t.node.attrs, ...attrs }));

function TocBar(p: BarProps) {
  const { editor, target } = p;
  const min = Number(target.node.attrs.minLevel);
  const max = Number(target.node.attrs.maxLevel);
  return (
    <Bar {...p} label="Table of contents">
      <Seg label="From" values={LEVELS} value={min} format={(v) => `H${v}`} onPick={(v) => setAttrs(editor, target, { minLevel: v, maxLevel: Math.max(max, v) })} />
      <span className="os-tb-sep" role="separator" />
      <Seg label="To" values={LEVELS} value={max} format={(v) => `H${v}`} onPick={(v) => setAttrs(editor, target, { maxLevel: v, minLevel: Math.min(min, v) })} />
    </Bar>
  );
}

function ChildPagesBar(p: BarProps) {
  return (
    <Bar {...p} label="Child pages">
      <Seg label="Depth" values={[1, 2, 3, 4, 5]} value={Number(p.target.node.attrs.depth)} format={String} onPick={(v) => setAttrs(p.editor, p.target, { depth: v })} />
    </Bar>
  );
}

function IncludeBar(p: BarProps & { services: Partial<DocServices>; openPicker(pos: number): void }) {
  const pageId = p.target.node.attrs.pageId as string | null;
  const block = p.target.node.attrs.targetBlockId as string | null;
  return (
    <Bar {...p} label="Included page">
      <IconBtn icon={FileInput} label="Change the included page" onClick={() => p.openPicker(p.target.pos)}>
        <span>Change</span>
      </IconBtn>
      {pageId && p.services.openPage ? (
        <IconBtn icon={ExternalLink} label="Open the included page" onClick={() => p.services.openPage?.(pageId, block ? `b-${block}` : undefined)} />
      ) : null}
    </Bar>
  );
}

export function AtomBar(p: BarProps & { services: Partial<DocServices>; openPicker(pos: number): void }) {
  const type = p.target.node.type.name;
  if (type === "toc") return <TocBar {...p} />;
  if (type === "childPages") return <ChildPagesBar {...p} />;
  if (type === "include") return <IncludeBar {...p} />;
  return null;
}
