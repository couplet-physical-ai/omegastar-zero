// What Docs' list views share (home, space, search, trash, templates): links that open in place, page rows,
// sections, the spaces by key, a space picker, a typeahead, debouncing and a doc's read-only render.

import { memo, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKey, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { BookOpen, X } from "lucide-react";
import { type Creator, type SelectOption, useCreateEntry } from "../../../../ui";
import type { PageRef } from "../../host/omega";
import { useMe, useSpaces } from "../../data/hooks";
import { isYours, listable, useYourSpace, YOUR_SPACE } from "../../shell/personal";
import type { DocSpace, PageSummary } from "../../data/types";
import { docsHref, isPlainClick } from "../../shell/nav";
import { loadStatic, type DocServices, type StaticModule } from "../../shell/editorApi";
import { PageGlyph, Restricted } from "../../shell/ui";
import { cancelWarm, warmOnPress, warmSoon } from "../../shell/sidebar/tree/prefetch";
import "./views.css";
import { useDocsPerson } from "../../data/person";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

/** A title as people read it: "Untitled" when empty. */
export const titleOf = (t: string | null | undefined) => (t ?? "").trim() || "Untitled";

type Open = (ref: PageRef) => void;

/** A link to a Docs view: a plain click opens it here; ⌘/middle click is the browser's (a new tab on the web). */
export function DocsLink({ to, open, className, children, onOpen, ...rest }: {
  to: PageRef; open: Open; className?: string; children: ReactNode; onOpen?(): void; "aria-label"?: string; title?: string; tabIndex?: number; id?: string; role?: string;
}) {
  const click = (e: MouseEvent<HTMLAnchorElement>) => {
    if (!isPlainClick(e)) return;
    e.preventDefault();
    onOpen?.();
    open(to);
  };
  // A page link warms its page on hover, focus or a touch (prefetch.ts), as the sidebar's rows do.
  const pg = to.kind === "docs.page" ? to.params?.pg ?? "" : "";
  const page = /^[0-9a-f-]{36}$/i.test(pg) ? pg.toLowerCase() : null;
  useEffect(() => (page ? () => cancelWarm(page) : undefined), [page]);
  const warmth = page
    ? { onPointerEnter: () => warmSoon(page), onPointerLeave: () => cancelWarm(page), onPointerDown: (e: PointerEvent<HTMLAnchorElement>) => warmOnPress(page, e.pointerType), onFocus: () => warmSoon(page), onBlur: () => cancelWarm(page) }
    : {};
  return <a href={docsHref(to)} data-own-click className={className} onClick={click} {...warmth} {...rest}>{children}</a>;
}

export interface RowPage {
  id: string;
  title: string;
  icon: string | null;
  restricted?: boolean;
}

/** One page in a list: its glyph, its title, and quiet facts on the right (space, when). */
export const PageRow = memo(function PageRow({ page, to, open, meta, className }: { page: RowPage; to: PageRef; open: Open; meta?: ReactNode; className?: string }) {
  return (
    <li className="dv-li">
      <DocsLink to={to} open={open} className={cx("dv-row", className)}>
        <PageGlyph icon={page.icon} size={15} />
        <span className="dv-row-title">
          {titleOf(page.title)}
          {page.restricted && <Restricted size={11} />}
        </span>
        {meta && <span className="dv-row-meta">{meta}</span>}
      </DocsLink>
    </li>
  );
});

/** A titled block of a view; `aside` sits on the heading's right (a filter, a count, an action). */
export function Section({ title, aside, children, className }: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  const id = useId();
  return (
    <section className={cx("dv-sec", className)} aria-labelledby={id}>
      <div className="dv-sec-head">
        <h2 id={id} className="dv-h2">{title}</h2>
        {aside && <div className="dv-sec-aside">{aside}</div>}
      </div>
      {children}
    </section>
  );
}

/** A space's mark: its emoji, else a quiet book. */
export function SpaceIcon({ icon, size = 16 }: { icon?: string | null; size?: number }) {
  if (icon) return <span className="dx-emoji" style={{ fontSize: size - 1, width: size, height: size }} aria-hidden>{icon}</span>;
  return <BookOpen size={size} className="dx-glyph" aria-hidden />;
}

/** Your personal space first (a list holds no one else's), then team spaces, each by name. */
export const bySpaceOrder = (a: DocSpace, b: DocSpace) => Number(b.kind === "personal") - Number(a.kind === "personal") || a.name.localeCompare(b.name);

/** The spaces you can see (never another person's personal one), by key, plus the list in directory order; `mine`
 * is your personal space's key (personalKeyOf). */
export function useSpaceIndex() {
  const q = useSpaces();
  const mine = useYourSpace(useMe().data, q.data);
  return useMemo(() => {
    // oxlint-disable-next-line unicorn/no-array-sort -- sorts an array this code owns, as in the Folio source
    const list = listable(q.data?.items ?? [], mine).sort(bySpaceOrder);
    return { list, byKey: new Map(list.map((s) => [s.key, s])), mine, loading: q.loading, error: q.error, refresh: q.refresh };
  }, [q.data, mine, q.loading, q.error, q.refresh]);
}

/** The name of a page's space: from the spaces you can see, else what the row says, else its key. */
export const spaceNameOf = (p: Pick<PageSummary, "space_key" | "space_name">, byKey: Map<string, DocSpace>) => byKey.get(p.space_key)?.name ?? p.space_name ?? p.space_key;

/** The value of the "Add new space…" entry; no space has it. */
const CREATE_VALUE = "\u0000create";

/** A native picker of spaces, your personal space first; `any` adds a first choice for "every space". With `create`,
 * the list ends with "Add new space…" for people who may create one, and the new space is picked. */
export function SpaceSelect({ value, onChange, spaces, any, label = "Space", id, className, required, create, name, onBlur, ...aria }: {
  value: string; onChange(v: string): void; spaces: DocSpace[]; any?: string; label?: string; id?: string; className?: string; required?: boolean;
  create?: Creator<SelectOption>; name?: string; onBlur?(): void; "aria-invalid"?: true; "aria-describedby"?: string; "aria-required"?: true;
}) {
  const entry = useCreateEntry(create, (made: SelectOption) => onChange(made.value));
  const yours = spaces.find((s) => isYours(s, undefined));
  const team = spaces.filter((s) => s.kind !== "personal");
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const opt = (s: DocSpace) => <option key={s.key} value={s.key}>{s.name}</option>;
  const pick = (v: string) => (v === CREATE_VALUE ? entry.start() : onChange(v));
  return (
    <>
      <select id={id} name={name} className={cx("field", className)} aria-label={id ? undefined : label} value={value} required={required} onChange={(e) => pick(e.target.value)} onBlur={onBlur} {...aria}>
        {any !== undefined && <option value="">{any}</option>}
        {!value && any === undefined && <option value="" disabled>Choose a space</option>}
        {yours && <option value={yours.key}>{YOUR_SPACE}</option>}
        {yours ? <optgroup label="Team spaces">{team.map(opt)}</optgroup> : team.map(opt)}
        {entry.allowed && <option value={CREATE_VALUE}>{entry.label}</option>}
      </select>
      {entry.dialog}
    </>
  );
}

/** `value`, `ms` after it last changed. */
export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

// ---------- typeahead ----------

export interface Choice {
  id: string;
  label: string;
  sub?: string | null;
  icon?: ReactNode;
  /** A "show more" row: picking it loads the next choices in its place instead of picking. */
  more?(): Promise<Choice[]>;
}

/** The list with `row` ("show more") replaced by what it loaded, dropping choices already in the list. */
function more(hits: Choice[], row: Choice, next: Choice[]): Choice[] {
  const kept = hits.filter((x) => x !== row);
  const have = new Set(kept.map((x) => x.id));
  return [...kept, ...next.filter((x) => !have.has(x.id))].slice(0, 40);
}

/**
 * A text field that suggests as you type (person, page): ↓ ↑ move, Enter picks, Escape closes the list (not the
 * dialog around it). `value` shows as the field's text; × clears it.
 */
export function Typeahead({ label, placeholder, search, value, onPick, id, className, ...aria }: {
  label: string; placeholder?: string; search(q: string): Promise<Choice[]>; value: Choice | null; onPick(c: Choice | null): void; id?: string; className?: string;
  /** A form field's state, from `fieldAria`. */
  required?: boolean; "aria-required"?: true; "aria-invalid"?: true; "aria-describedby"?: string;
}) {
  const auto = useId();
  const fieldId = id ?? `ta${auto}`;
  const [text, setText] = useState<string | null>(null);
  const [hits, setHits] = useState<Choice[]>([]);
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const typed = useDebounced(text, 150);
  const open = text !== null && hits.length > 0;
  useEffect(() => {
    if (typed === null) return;
    let on = true;
    search(typed.trim()).then((h) => on && (setHits(h.slice(0, 8)), setSel(0)), () => on && setHits([]));
    return () => void (on = false);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  }, [typed]); // eslint-disable-line react-hooks/exhaustive-deps
  // Escape with the list open closes the list only: stop it before a dialog's own Escape listener sees it.
  useEffect(() => {
    const el = input.current;
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || text === null) return;
      e.stopPropagation();
      e.preventDefault();
      setText(null);
    };
    el?.addEventListener("keydown", esc);
    return () => el?.removeEventListener("keydown", esc);
  }, [text]);
  const pick = (c: Choice | null) => {
    if (c?.more) return void c.more().then((next) => setHits((h) => more(h, c, next)), () => {});
    onPick(c);
    setText(null);
    setHits([]);
  };
  const key = (e: ReactKey) => {
    if (!open) return;
    if (e.key === "ArrowDown") setSel((s) => Math.min(hits.length - 1, s + 1));
    else if (e.key === "ArrowUp") setSel((s) => Math.max(0, s - 1));
    else if (e.key === "Enter") pick(hits[sel] ?? null);
    else return;
    e.preventDefault();
  };
  return (
    <div className={cx("dv-ta", className)}>
      <input
        ref={input}
        id={fieldId}
        className="field dv-ta-input"
        role="combobox"
        aria-label={id ? undefined : label}
        aria-expanded={open}
        aria-controls={`${fieldId}-list`}
        aria-autocomplete="list"
        aria-activedescendant={open ? `${fieldId}-o${sel}` : undefined}
        autoComplete="off"
        spellCheck={false}
        placeholder={placeholder}
        value={text ?? value?.label ?? ""}
        onChange={(e) => setText(e.target.value)}
        onFocus={() => text === null && !value && setText("")}
        onBlur={() => setTimeout(() => setText(null), 120)}
        onKeyDown={key}
        {...aria}
      />
      {value && text === null && (
        <button type="button" className="dv-ta-clear" aria-label={`Clear ${label.toLowerCase()}`} onClick={() => pick(null)}>
          <X size={13} aria-hidden />
        </button>
      )}
      {open && (
        <ul className="dv-ta-list" id={`${fieldId}-list`} role="listbox" aria-label={label}>
          {hits.map((h, i) => (
            <li key={h.id} id={`${fieldId}-o${i}`} role="option" aria-selected={i === sel} className="dv-ta-opt" onMouseDown={(e) => (e.preventDefault(), pick(h))} onMouseMove={() => setSel(i)}>
              {h.icon}
              <span className="dv-ta-label">{h.label}</span>
              {h.sub && <span className="dv-ta-sub">{h.sub}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Enter in a one-line field submits (the dialog's buttons sit outside the form). */
export function submitOnEnter(e: ReactKey<HTMLElement>, go: () => void) {
  const el = e.target as HTMLElement;
  if (e.key !== "Enter" || e.shiftKey || e.defaultPrevented || el.tagName !== "INPUT" || e.nativeEvent.isComposing) return;
  if (el.getAttribute("role") === "combobox" && el.getAttribute("aria-expanded") === "true") return;
  e.preventDefault();
  go();
}

/** A form ref: marks its first field for the dialog's focus trap (Field takes no data-autofocus of its own). */
export const focusFirstField = (form: HTMLFormElement | null) => void form?.querySelector("input, textarea, select")?.setAttribute("data-autofocus", "");

// ---------- a doc, read-only ----------

let staticMod: StaticModule | null = null;

interface PmNode {
  type?: string;
  text?: string;
  attrs?: { level?: number };
  content?: PmNode[];
}
const textOf = (n: PmNode): string => n.text ?? (n.content ?? []).map(textOf).join("");

/** The doc's text as plain blocks: what shows before the static renderer's code is in. */
export function plainBlocks(doc: unknown): { h: number; text: string }[] {
  const root = doc as PmNode | null;
  return (root?.content ?? []).slice(0, 200).map((n) => ({ h: n.type === "heading" ? Math.min(3, Number(n.attrs?.level ?? 1)) : 0, text: textOf(n) }));
}

/** A doc's content, read-only, at the width of its column: plain text at once, the real render when it loads. */
export function StaticDoc({ doc, pageId, services, className }: { doc: unknown; pageId?: string; services?: Partial<DocServices>; className?: string }) {
  const [m, setM] = useState<StaticModule | null>(staticMod);
  const person = useDocsPerson();
  useEffect(() => {
    if (m) return;
    let on = true;
    void loadStatic().then((x) => on && setM((staticMod = x)), () => {});
    return () => void (on = false);
  }, [m]);
  const blocks = useMemo(() => (m ? [] : plainBlocks(doc)), [m, doc]);
  if (m) return <m.DocStatic doc={doc} width="full" services={services} pageId={pageId} person={person} className={cx("os-doc--embedded", className)} />;
  return (
    <div className={cx("dv-plain", className)} aria-busy="true">
      {blocks.map((b, i) => (b.h ? <div key={i} className={`dv-plain-h h${b.h}`}>{b.text}</div> : <p key={i}>{b.text || "\u00a0"}</p>))}
    </div>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
