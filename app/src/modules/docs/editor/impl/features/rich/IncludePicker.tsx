// Include picker: search a page, then include all of it or one of its blocks (a live, read-only excerpt).
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { Editor } from "@tiptap/core";
import { ArrowLeft, FileText, Hash, Pilcrow, Square } from "lucide-react";
import { Popover, type Anchor } from "../../../ui/Popover";
import { MenuList, step, type MenuEntry } from "../../../ui/MenuList";
import { fuzzyFilter } from "../../../ui/fuzzy";
import type { DocServices, PageHit } from "../../../types";
import { refocus, useFocusSoon } from "./live";
import { BLOCK_NAMES } from "../../blockNames";

type J = { type: string; attrs?: Record<string, unknown>; content?: J[]; text?: string };

export interface BlockChoice {
  id: string;
  type: string;
  label: string;
  level?: number;
}

const TYPE_LABEL = BLOCK_NAMES;

/** Plain text of a JSON node: inline runs joined directly, blocks separated by a space. */
function textOf(n: J): string {
  const kids = n.content ?? [];
  const inline = kids.some((c) => c.type === "text");
  return (n.text ?? "") + kids.map(textOf).join(inline ? "" : " ");
}

type Pointable = J & { attrs: { blockId: string } };

const isPointable = (b: J): b is Pointable => typeof b.attrs?.blockId === "string" && b.type !== "include";

/** An expand is named by its title; every other block by its text. */
function rawLabel(b: J, text: string): string {
  if (b.type !== "expand") return text;
  return String(b.attrs?.title ?? "") || text;
}

function choiceLabel(b: J): string {
  const text = textOf(b).replace(/\s+/g, " ").trim();
  const label = rawLabel(b, text).slice(0, 90);
  return label || TYPE_LABEL[b.type] || b.type;
}

const headingLevel = (b: J): number | undefined => (b.type === "heading" ? Number(b.attrs?.level ?? 1) : undefined);

const toChoice = (b: Pointable): BlockChoice => ({ id: b.attrs.blockId, type: b.type, label: choiceLabel(b), level: headingLevel(b) });

/** The top-level blocks of a page an include can point at (blocks with a stable id). */
export function blockChoices(doc: unknown): BlockChoice[] {
  const d = doc as J | null;
  if (!d || d.type !== "doc") return [];
  return (d.content ?? []).filter(isPointable).map(toChoice);
}

function usePageSearch(search: DocServices["searchPages"] | undefined, q: string, on: boolean): PageHit[] | null {
  const [res, setRes] = useState<PageHit[] | null>(null);
  useEffect(() => {
    if (!on || !search) return;
    let live = true;
    const t = setTimeout(() => search(q).then((r) => live && setRes(r), () => live && setRes([])), q ? 150 : 0);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q, on, search]);
  return res;
}

function usePageBlocks(getPage: DocServices["getPage"], page: PageHit | null): BlockChoice[] | null {
  const [res, setRes] = useState<{ id: string; blocks: BlockChoice[] } | null>(null);
  useEffect(() => {
    if (!page || !getPage) return;
    let live = true;
    getPage(page.id).then(
      (p) => live && setRes({ id: page.id, blocks: p && "doc" in p ? blockChoices(p.doc) : [] }),
      () => live && setRes({ id: page.id, blocks: [] }),
    );
    return () => void (live = false);
  }, [page, getPage]);
  return res && page && res.id === page.id ? res.blocks : null;
}

const blockIcon = (b: BlockChoice) => (b.type === "heading" ? <Hash size={14} /> : b.type === "paragraph" ? <Pilcrow size={14} /> : <Square size={14} />);

function pageEntries(hits: PageHit[] | null, self: string): MenuEntry[] {
  return (hits ?? []).map((p) => ({
    key: p.id,
    label: p.title || "Untitled",
    icon: p.icon ? <span>{p.icon}</span> : <FileText size={14} />,
    detail: p.id === self ? "This page cannot include itself" : p.space,
    disabled: p.id === self,
  }));
}

function blockEntries(blocks: BlockChoice[] | null, q: string): MenuEntry[] {
  const whole: MenuEntry = { key: "", label: "Whole page", icon: <FileText size={14} />, detail: "Everything on the page, kept in sync" };
  const list = fuzzyFilter(q, blocks ?? [], (b) => [b.label, TYPE_LABEL[b.type] ?? b.type]);
  return [
    ...(q ? [] : [whole]),
    ...list.map((b) => ({ key: b.id, label: b.label, icon: blockIcon(b), detail: b.level ? `Heading ${b.level}` : TYPE_LABEL[b.type], group: "One block" })),
  ];
}

export interface IncludePickerProps {
  editor: Editor;
  services: Partial<DocServices>;
  pageId: string;
  anchor: Anchor;
  /** Edit this include node instead of inserting a new one. */
  editPos?: number;
  onClose(): void;
}

function useIncludeChoice(p: IncludePickerProps) {
  return (pageId: string, blockId: string | null) => {
    const { editor, editPos } = p;
    const node = editPos === undefined ? null : editor.state.doc.nodeAt(editPos);
    if (node?.type.name === "include") editor.view.dispatch(editor.state.tr.setNodeMarkup(editPos!, undefined, { ...node.attrs, pageId, targetBlockId: blockId }));
    else editor.chain().focus(undefined, { scrollIntoView: false }).osInsertInclude(pageId, blockId).run();
    p.onClose();
    refocus(editor);
  };
}

export function IncludePicker(p: IncludePickerProps) {
  const { services } = p;
  const [page, setPage] = useState<PageHit | null>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useFocusSoon(() => input.current, [page]);
  const hits = usePageSearch(services.searchPages, query, !page);
  const blocks = usePageBlocks(services.getPage, page);
  const items = useMemo(() => (page ? blockEntries(blocks, query) : pageEntries(hits, p.pageId)), [page, blocks, hits, query, p.pageId]);
  const choose = useIncludeChoice(p);
  const pick = (it: MenuEntry) => {
    if (page) return choose(page.id, it.key || null);
    const hit = hits?.find((h) => h.id === it.key);
    if (!hit) return;
    if (!services.getPage) return choose(hit.id, null);
    setPage(hit);
    setQuery("");
    setActive(0);
  };
  const back = () => {
    setPage(null);
    setQuery("");
    setActive(0);
  };
  const close = () => {
    p.onClose();
    refocus(p.editor);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive(step(items, active, e.key === "ArrowDown" ? 1 : -1));
    } else if (e.key === "Enter" && items[active] && !items[active].disabled) {
      e.preventDefault();
      pick(items[active]);
    } else if (e.key === "Backspace" && page && !query) back();
  };
  const loading = page ? !blocks : !hits;
  return (
    <Popover open anchor={p.anchor} placement="bottom-start" onClose={close} className="os-rich-pop os-rich-include" label="Include a page" fitHeight>
      {page ? (
        <div className="os-rich-head">
          <button type="button" className="os-ib" aria-label="Back to pages" title="Back (Backspace)" onClick={back}>
            <ArrowLeft size={14} />
          </button>
          <span className="os-rich-title">{page.title || "Untitled"}</span>
        </div>
      ) : null}
      <input
        ref={input}
        className="os-field"
        value={query}
        placeholder={page ? "Filter sections" : "Search pages to include"}
        role="combobox"
        aria-expanded="true"
        aria-controls="os-rich-include-list"
        aria-activedescendant={items[active] ? `os-rich-include-list-${active}` : undefined}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={onKey}
      />
      <MenuList id="os-rich-include-list" items={items} active={active} onActive={setActive} onPick={pick} label={page ? "Blocks" : "Pages"} empty={loading ? "Searching…" : page ? "No block matches" : "No page matches"} className="os-rich-list" />
    </Popover>
  );
}
