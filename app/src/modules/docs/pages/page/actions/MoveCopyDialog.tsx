// Move or copy a page: pick a space, then where in it (the top level, or under a page of its tree), and for a copy
// its title and what comes along. One line says who will see it there when that changes.

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { AlertCircle, CornerLeftUp, Lock } from "lucide-react";
import { type FieldBinding, fieldAria, FieldError, FieldGroup, FieldLabel, FieldMark, formKey, useCreateEntry, useForm, useFormContext } from "../../../../../ui";
import { FormDialog } from "../../../host/ui";
import type { PageRef } from "../../../host/omega";
import { asConnectError, withWords } from "../../../host/connect";
import { pageTitle } from "../../../rules";
import { spaceCreator } from "../../../shell/sidebar/CreateSpaceDialog";
import { COPY_TOO_LARGE, movesMore, ONLY_ADMIN_MOVES, moveRefusal, sayError } from "../../../data/codeWords";
import { movePage } from "../../../data/actions";
import { paths } from "../../../data/client";
import { useMe, useSpaces, useTree } from "../../../data/hooks";
import { cache, docs } from "../../../data/store";
import { ancestorsOf, childrenOf, heightOf, indexTree, tooDeep, type TreeIndex } from "../../../data/tree";
import { atLeast, type DocSpace, type Level, type PageSummary, type SpaceTree, type TreeNode } from "../../../data/types";
import { tooDeepWords } from "../../../shell/sidebar/tree/model";
import { docsRef } from "../../../shell/nav";
import { PageGlyph, PopoverMark, Skeleton } from "../../../shell/ui";

export type MoveCopyMode = "move" | "copy";

export interface MoveCopyDialogProps {
  page: Pick<PageSummary, "id" | "title" | "icon" | "space_key" | "parent_id" | "restricted" | "child_count"> & { my_level?: Level | null };
  mode: MoveCopyMode;
  onClose(): void;
  /** The page where it now is (move) or the new copy (copy). */
  onDone(ref: PageRef): void;
  /** Kept for callers; moves no longer pin access (a widening move is a page admin's explicit go-ahead). */
  onShare?(): void;
}

const MAX_ROWS = 300;
const TOP = "";

interface Row {
  id: string;
  label: string;
  depth: number;
  hint?: string;
  glyph?: ReactNode;
  restricted?: boolean;
}

/** A space's emoji, else its first letter in a quiet square. */
const spaceGlyph = (s: DocSpace) => <span className="dx-mc-mark" aria-hidden>{s.icon || (s.name.trim()[0] ?? "?").toUpperCase()}</span>;

export function MoveCopyDialog(props: MoveCopyDialogProps) {
  return <MoveCopyForm {...props} />;
}

interface MoveCopyValues {
  space: string;
  /** "" for the top level. */
  parent: string;
  title: string;
  children: boolean;
  attachments: boolean;
  labels: boolean;
}

function MoveCopyForm({ page, mode, onClose, onDone }: MoveCopyDialogProps) {
  const form = useForm({
    formKey: formKey("docs", mode, page.id),
    initial: { space: page.space_key, parent: page.parent_id ?? TOP, title: `Copy of ${page.title || "Untitled"}`, children: false, attachments: true, labels: true },
    rules: { space: { label: "Space", required: true }, title: { ...pageTitle, label: "Title of the copy", required: mode === "copy" } },
    // `POST /pages/{id}/move` names parent_id, `POST /pages/{id}/copy` names title.
    serverFields: { parent_id: "parent", space_key: "space" },
    onSubmit: async (v: MoveCopyValues): Promise<PageRef | null> => {
      const parent = v.parent || null;
      try {
        if (mode === "copy") return await copyIt(page, v.space, parent, v, !!wide && admin);
        return await moveIt(page, v.space, parent, tree.index, !!wide && admin);
      } catch (e) {
        const refusal = refusalOf(e, page, mode === "copy" && !!wide && admin);
        if (refusal) return (refusedWide(refusal), null);
        const tooMany = mode === "copy" && asConnectError(e).code === "docs_too_large";
        throw withWords(e, tooMany ? COPY_TOO_LARGE : sayError(e, "That didn't work. Try again."));
      }
    },
    onSuccess: (ref) => ref && onDone(ref),
  });
  const { space, children } = form.values;
  const parent = form.values.parent || null;
  const [wide, refusedWide] = useWidens(page, mode, space, parent, children);
  const admin = wide?.canWiden ?? page.my_level === "admin";
  const spaces = useSpaces();
  const tree = useTree(space);
  const spaceName = spaces.data?.items.find((s) => s.key === space)?.name ?? tree.data?.space.name ?? space;
  const max = useMe().data?.limits?.max_depth ?? null;
  const deep = !!tree.index && tooDeep(tree.index, parent, mode === "copy" && !children ? 1 : subtreeHeight(page, tree.index, space), max);
  const same = space === page.space_key && parent === page.parent_id;
  const pick = (key: string) => {
    if (key !== space) form.patch({ space: key, parent: TOP });
  };
  const verb = mode === "move" ? "Move" : "Copy";
  const note = wide ? null : consequence(mode, page, space, spaceName, parent, tree.index);
  const blocked = !!wide && !admin;
  return (
    <FormDialog
      form={form}
      title={`${verb} “${page.title || "Untitled"}”`}
      onClose={onClose}
      className="dx-movecopy"
      actions={note && <p className="dx-mc-note">{note}</p>}
      submit={blocked ? null : wide ? `${verb} anyway` : `${verb} here`}
      submitDisabled={(mode === "move" && same) || !tree.data || deep}
    >
      <PopoverMark />
      <SpacePicker spaces={spaces.data?.items ?? null} current={page.space_key} value={space} onChange={pick} />
      <ParentPicker page={page} mode={mode} tree={tree} spaceName={spaceName} value={parent} onChange={(id) => form.set("parent", id ?? TOP)} />
      {mode === "move" && same && <p className="dx-mc-hint">It's already here. Pick another place.</p>}
      {mode === "copy" && <CopyOptions page={page} />}
      {deep && <p className="dx-mc-hint" role="status">{tooDeepWords(max!)}</p>}
      {wide && (
        <p className="dx-mc-warn" role="status">
          <AlertCircle size={14} aria-hidden />
          <span>{widenWords(mode, admin, wide)}</span>
        </p>
      )}
    </FormDialog>
  );
}

/** Levels the page brings along: from the tree it is in when known, else at least what its child count says. */
function subtreeHeight(page: MoveCopyDialogProps["page"], dest: TreeIndex, destSpace: string): number {
  const own = destSpace === page.space_key ? dest : cache.peek<SpaceTree>(paths.tree(page.space_key));
  const ix = own && "byId" in own ? own : own ? indexTree(own.nodes) : null;
  return ix?.byId.has(page.id) ? heightOf(ix, page.id) : page.child_count > 0 ? 2 : 1;
}

/** A place that would let more people see the page: the server's dry run (missing `widens`: unknown, said nothing),
 *  or its refusal on a try. `canWiden`: you may go ahead (a page admin); `more`: how many people (admins only). */
interface Widening {
  canWiden?: boolean;
  more?: number;
  /** A copy's go-ahead was refused (403): some page copied with it has readers this person doesn't admin. */
  notAdminOfAll?: boolean;
}

const COPY_WIDENS = "The copy would be readable by more people than this page is";
const PICK_OR_ASK = "Pick a place whose readers can already see the page, or ask an admin of the page.";

/** The warning line: page admins see the count (move) and may go ahead; others are told why there's no button. */
function widenWords(mode: MoveCopyMode, admin: boolean, w: Widening): string {
  if (mode === "move") return admin ? movesMore(w.more) : ONLY_ADMIN_MOVES;
  if (w.notAdminOfAll) return `${COPY_WIDENS}, and you're not an admin of every page it copies that more people would read. ${PICK_OR_ASK}`;
  return admin ? "More people will be able to read the copy than can read this page." : `${COPY_WIDENS}, so it can't go here. ${PICK_OR_ASK}`;
}

/** 409 docs_copy_widens, a copy's widen refused 403 (not admin of each widening page), or docs_move_widens. */
function refusalOf(e: unknown, page: MoveCopyDialogProps["page"], widened: boolean): Widening | null {
  const code = asConnectError(e).code;
  if (code === "docs_copy_widens") return { canWiden: page.my_level === "admin" };
  if (widened && code === "docs_level_required") return { canWiden: false, notAdminOfAll: true };
  const m = moveRefusal(e);
  return m ? { canWiden: m.canWiden, ...(m.more !== undefined ? { more: m.more } : {}) } : null;
}

/** Asked again for each new place; a refusal on a try overrides until the place changes. */
function useWidens(page: MoveCopyDialogProps["page"], mode: MoveCopyMode, space: string, parent: string | null, children: boolean): [Widening | null, (w: Widening) => void] {
  const [found, setFound] = useState<Widening | null>(null);
  const [refused, setRefused] = useState<Widening | null>(null);
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes, as in the Folio source
    setFound(null);
    setRefused(null);
    if (mode === "move" && space === page.space_key && parent === page.parent_id) return;
    let on = true;
    const ask = () => (mode === "copy" ? docs().copyWidens(page.id, { space_key: space, parent_id: parent, include_children: children }) : docs().moveWidens(page.id, { space_key: space, parent_id: parent }));
    const t = setTimeout(() => void ask().then((r) => on && setFound(dryRun(r)), () => {}), 200);
    return () => ((on = false), clearTimeout(t));
  }, [page.id, page.space_key, page.parent_id, mode, space, parent, children]);
  return [refused ?? found, setRefused];
}

function dryRun(r: { widens?: boolean; can_widen?: boolean; more?: number }): Widening | null {
  if (r.widens !== true) return null;
  return { ...(typeof r.can_widen === "boolean" ? { canWiden: r.can_widen } : {}), ...(typeof r.more === "number" ? { more: r.more } : {}) };
}

/** Who decides the readers at a place: its nearest restricted page ("“Payroll”"), else the space. */
function whereOf(spaceName: string, parent: string | null, ix: TreeIndex | null): string {
  const node = parent && ix ? ix.byId.get(parent) : undefined;
  // oxlint-disable-next-line unicorn/no-array-reverse -- reverses an array this code owns, as in the Folio source
  const lock = node && ix ? [...ancestorsOf(ix, node.id), node].reverse().find((n) => n.restricted) : undefined;
  return lock ? `“${lock.title || "Untitled"}”` : spaceName;
}

async function moveIt(page: MoveCopyDialogProps["page"], space: string, parent: string | null, ix: TreeIndex | null, widen = false): Promise<PageRef> {
  const kids = ix ? childrenOf(ix, parent).filter((n) => n.id !== page.id) : [];
  await movePage({ id: page.id, from: page.space_key, to: space, parent, after: kids.at(-1)?.id ?? null, ...(widen ? { widen } : {}) });
  return docsRef.page(space, page.id);
}

type CopyOpts = { title: string; children: boolean; attachments: boolean; labels: boolean };

async function copyIt(page: MoveCopyDialogProps["page"], space: string, parent: string | null, o: CopyOpts, widen = false): Promise<PageRef> {
  const beside = space === page.space_key && parent === page.parent_id;
  const r = await docs().copyPage(page.id, {
    space_key: space, parent_id: parent, ...(beside ? { after_id: page.id } : {}), title: o.title.trim(),
    include_children: o.children, include_attachments: o.attachments, include_labels: o.labels, ...(widen ? { widen: true } : {}),
  });
  cache.invalidate(paths.tree(space));
  return docsRef.page(r.space_key, r.id);
}

/** Who will see it at the new place, when that differs from now (or null). */
export function consequence(mode: MoveCopyMode, page: MoveCopyDialogProps["page"], space: string, spaceName: string, parent: string | null, ix: TreeIndex | null): string | null {
  const where = whereOf(spaceName, parent, ix);
  const lock = where !== spaceName;
  if (mode === "copy" && page.restricted) return `The copy isn't restricted: people who can see ${where} will see it.`;
  if (mode === "move" && page.restricted) return space !== page.space_key || lock ? "It stays restricted to the same people." : null;
  if (lock) return `Only people who can see ${where} will see it.`;
  if (space !== page.space_key) return `People who can see ${spaceName} will see it.`;
  return null;
}

/** Enter in a find box filters; it never sends the dialog's form. */
const keepEnter = (e: KeyboardEvent) => e.key === "Enter" && e.preventDefault();

function SpacePicker({ spaces, current, value, onChange }: { spaces: DocSpace[] | null; current: string; value: string; onChange(key: string): void }) {
  const [q, setQ] = useState("");
  const entry = useCreateEntry(spaceCreator, (made) => onChange(made.value));
  const rows = useMemo(() => {
    const w = q.trim().toLowerCase();
    const fit = (s: DocSpace) => !s.archived_at && (s.key === current || atLeast(s.my_level, "edit"));
    const hit = (s: DocSpace) => !w || s.name.toLowerCase().includes(w) || s.key.toLowerCase().includes(w);
    return (spaces ?? []).filter((s) => fit(s) && hit(s)).map((s): Row => ({ id: s.key, label: s.name, depth: 0, glyph: spaceGlyph(s), hint: s.kind === "personal" ? "Personal" : undefined }));
  }, [spaces, q, current]);
  return (
    <FieldGroup name="space" label="Space" className="dx-mc-block">
      {(field) => (
        <>
          <input id="dx-mc-space-q" className="field" value={q} placeholder="Find a space" aria-label="Find a space" onChange={(e) => setQ(e.target.value)} onKeyDown={keepEnter} />
          {!spaces ? (
            <Skeleton rows={3} />
          ) : (
            <PickList
              field={field}
              label="Spaces"
              rows={rows}
              value={value}
              onChange={onChange}
              empty="No space matches, or you can't add pages there."
              className="dx-mc-spaces"
              create={entry.allowed ? { label: entry.label, start: () => entry.start(q.trim()) } : undefined}
            />
          )}
          {entry.dialog}
        </>
      )}
    </FieldGroup>
  );
}

interface ParentPickerProps {
  page: MoveCopyDialogProps["page"];
  mode: MoveCopyMode;
  tree: ReturnType<typeof useTree>;
  spaceName: string;
  value: string | null;
  onChange(id: string | null): void;
}

function ParentPicker({ page, mode, tree, spaceName, value, onChange }: ParentPickerProps) {
  const [q, setQ] = useState("");
  const all = useMemo(() => (tree.index ? flatten(tree.index, mode === "move" ? page.id : null) : []), [tree.index, mode, page.id]);
  const rows = useMemo(() => filterRows(all, q, tree.index), [all, q, tree.index]);
  const top: Row = { id: TOP, label: `Top level of ${spaceName}`, depth: 0, glyph: <CornerLeftUp size={14} className="dx-glyph" aria-hidden /> };
  const shown = q.trim() ? rows : [top, ...rows];
  return (
    <FieldGroup name="parent" label="Put it under" className="dx-mc-block">
      {(field) => (
        <>
          <input id="dx-mc-page-q" className="field" value={q} placeholder="Filter pages" aria-label="Filter pages" onChange={(e) => setQ(e.target.value)} onKeyDown={keepEnter} />
          {!tree.data && !tree.error && <Skeleton rows={5} />}
          {!tree.data && tree.error && <p className="dx-mc-hint">Couldn't load this space's pages.</p>}
          {tree.data && (
            <PickList field={field} label="Pages" rows={shown.slice(0, MAX_ROWS)} value={value ?? TOP} onChange={(id) => onChange(id || null)} empty="No page matches." className="dx-mc-pages" />
          )}
          {shown.length > MAX_ROWS && <p className="dx-mc-hint">Showing {MAX_ROWS} of {shown.length.toLocaleString("en-US")} pages. Type to find the one you want.</p>}
        </>
      )}
    </FieldGroup>
  );
}

/** The tree depth first (a moved page's own subtree left out: it can't go inside itself). */
function flatten(ix: TreeIndex, without: string | null): Row[] {
  const out: Row[] = [];
  const walk = (id: string | null, depth: number) => {
    for (const n of childrenOf(ix, id)) {
      if (n.id === without) continue;
      out.push({ id: n.id, label: n.title || "Untitled", depth, glyph: <PageGlyph icon={n.icon} size={14} />, restricted: n.restricted });
      walk(n.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

/** While filtering: the matches flat, each with its path as a hint. */
function filterRows(rows: Row[], q: string, ix: TreeIndex | null): Row[] {
  const w = q.trim().toLowerCase();
  if (!w) return rows;
  const path = (id: string) => (ix ? ancestorsOf(ix, id).map((n: TreeNode) => n.title || "Untitled").join(" › ") : "");
  return rows.filter((r) => r.label.toLowerCase().includes(w)).map((r) => ({ ...r, depth: 0, hint: path(r.id) || undefined }));
}

function CopyOptions({ page }: { page: MoveCopyDialogProps["page"] }) {
  const form = useFormContext();
  const box = (key: "children" | "attachments" | "labels", label: ReactNode, disabled = false) => {
    const f = form.field(key);
    return (
      <label className="dx-mc-check" htmlFor={f.id}>
        <input type="checkbox" id={f.id} name={f.name} checked={f.value === true && !disabled} disabled={disabled} onChange={(e) => f.onChange(e.target.checked)} {...fieldAria(f)} />
        {label}
        <FieldMark required={f.required} />
      </label>
    );
  };
  const title = form.input("title");
  return (
    <div className="dx-mc-block">
      <FieldLabel field={form.field("title")}>Title of the copy</FieldLabel>
      <input className="field" {...title} />
      <FieldError field={form.field("title")} />
      <div className="dx-mc-checks" role="group" aria-label="Copy along">
        {box("children", page.child_count ? `Pages under it (${page.child_count})` : "Pages under it (none)", !page.child_count)}
        {box("attachments", "Attachments")}
        {box("labels", "Labels")}
      </div>
    </div>
  );
}

/** A single-choice list (listbox): ↑ ↓ Home End move the choice; the list is one Tab stop. */
interface PickListProps {
  /** The form field the list chooses: its id (where an error moves the focus) and its required and error state. */
  field?: FieldBinding;
  label: string;
  rows: Row[];
  value: string;
  onChange(id: string): void;
  empty: string;
  className?: string;
  /** A last row, "Add new …": arrows reach it without picking it; Enter, Space or a click starts it. */
  create?: { label: string; start(): void };
}

function PickList({ field, label, rows, value, onChange, empty, className, create }: PickListProps) {
  const id = useId();
  const box = useRef<HTMLUListElement | null>(null);
  const [onCreate, setOnCreate] = useState(false);
  const at = rows.findIndex((r) => r.id === value);
  const move = (i: number) => {
    setOnCreate(false);
    const r = rows[Math.max(0, Math.min(rows.length - 1, i))];
    if (!r) return;
    onChange(r.id);
    box.current?.querySelector(`[data-row="${CSS_ID(r.id)}"]`)?.scrollIntoView?.({ block: "nearest" });
  };
  const key = (e: KeyboardEvent) => {
    if (create && (onCreate || !rows.length) && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      return create.start();
    }
    if (create && !onCreate && (e.key === "End" || (e.key === "ArrowDown" && at >= rows.length - 1))) {
      e.preventDefault();
      return setOnCreate(true);
    }
    if (e.key === "Enter") return e.preventDefault();
    const to: Record<string, number> = { ArrowDown: onCreate ? rows.length - 1 : at + 1, ArrowUp: onCreate ? rows.length - 1 : at - 1, Home: 0, End: rows.length - 1 };
    if (!(e.key in to)) return;
    e.preventDefault();
    move(to[e.key] ?? 0);
  };
  const createRow = create && (
    <li id={`${id}-new`} role="option" aria-selected={false} className={`dx-pick-row${onCreate || !rows.length ? " dx-pick-active" : ""}`} onClick={create.start}>
      <span className="dx-pick-label">{create.label}</span>
    </li>
  );
  if (!rows.length && !create) return <p className="dx-mc-hint">{empty}</p>;
  return (
    <>
      {!rows.length && <p className="dx-mc-hint">{empty}</p>}
      <ul
        ref={box}
        id={field?.id}
        aria-required={field?.required || undefined}
        aria-invalid={field?.error ? true : undefined}
        aria-describedby={field?.describedBy}
        className={`dx-pick ${className ?? ""}`}
        role="listbox"
        aria-label={label} tabIndex={0} aria-activedescendant={onCreate || !rows.length ? `${id}-new` : at >= 0 ? `${id}-${at}` : undefined} onKeyDown={key}>
        {rows.map((r, i) => (
          <li key={r.id || "top"} id={`${id}-${i}`} data-row={CSS_ID(r.id)} role="option" aria-selected={r.id === value} className="dx-pick-row" style={{ paddingLeft: 8 + r.depth * 16 }} onClick={() => onChange(r.id)}>
            {r.glyph}
            <span className="dx-pick-label">{r.label}</span>
            {r.restricted && <Lock size={12} className="dx-pick-lock" aria-label="Restricted" />}
            {r.hint && <span className="dx-pick-hint">{r.hint}</span>}
          </li>
        ))}
        {createRow}
      </ul>
    </>
  );
}

const CSS_ID = (id: string) => (id || "top").replace(/[^\w-]/g, "_");
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
