// The link form (Mod-K, toolbar, bubble, card Edit): Link first, then optional Text. A URL typed into Text is the
// link; empty Text makes a smart link (page title). Words in the Link field search pages (a page link chip).
import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { FieldMark, type InputProps, useForm } from "../../../../../../../ui";
import { LoaderCircle, Unlink } from "lucide-react";
import { MenuList, step, type MenuEntry } from "../../../../ui/MenuList";
import type { DocServices, PageHit } from "../../../../types";
import { focusWhenShown } from "../ui/focus";
import { isPerViewerLink, normalizeHref } from "./url";
import { hasUserinfo } from "./userinfo";

export interface FormValue {
  text: string;
  href: string;
  existing: boolean;
  /** The link's text is its URL: Text starts empty. */
  bare: boolean;
  /** Opened by pasting a link with credentials over a selection: the form starts in that error, Link empty. */
  refused?: boolean;
}

export type FormResult = { kind: "link"; text: string; href: string } | { kind: "page"; text: string; page: PageHit };

export interface LinkFormProps {
  value: FormValue;
  services: DocServices;
  onApply(result: FormResult): void;
  onCancel(): void;
  onRemove(): void;
  /** The page title for a URL (form "Use page title"); null when none. */
  fetchTitle(href: string): Promise<string | null>;
}

const SEARCH_MS = 150;
const looksLikeUrl = (s: string) => /^(https?:\/\/|www\.|mailto:|tel:|omegastar:)/i.test(s.trim()) || /^[^\s]+\.[a-z]{2,}(\/\S*)?$/i.test(s.trim());

function usePageSearch(services: DocServices, query: string) {
  const [hits, setHits] = useState<PageHit[]>([]);
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2 || looksLikeUrl(q) || hasUserinfo(q) || typeof services.searchPages !== "function") {
      // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes
      setHits([]);
      return;
    }
    let live = true;
    const t = window.setTimeout(() => {
      void services.searchPages(q).then((r) => live && setHits(r.slice(0, 6)), () => live && setHits([]));
    }, SEARCH_MS);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [services, query]);
  return hits;
}

const hitEntries = (hits: PageHit[]): MenuEntry[] =>
  hits.map((h) => ({ key: h.id, label: h.title || "Untitled", detail: h.space, icon: h.icon ? <span>{h.icon}</span> : undefined, group: "Pages" }));

/** A URL typed into Text with Link left empty is the link (its text then the page title). */
export function splitTyped(text: string, url: string): { text: string; raw: string } {
  const urlInText = url.trim() === "" && /^(https?:\/\/|www\.)\S+$/i.test(text.trim()) && (!!normalizeHref(text) || hasUserinfo(text));
  return urlInText ? { text: "", raw: text } : { text, raw: url };
}

export const USERINFO_ERROR = "Links with a username or password in them can't be saved";
const urlError = (raw: string) => (raw.trim() ? "Enter a web address, like https://example.com, or search for a page" : "Enter a link or search for a page");

interface UrlFieldProps {
  inputRef: RefObject<HTMLInputElement | null>;
  input: InputProps;
  hits: PageHit[];
  active: number;
  setActive(i: number): void;
  error: string | undefined;
  onPick(hit: PageHit): void;
}

function UrlField({ inputRef, input, hits, active, setActive, error, onPick }: UrlFieldProps) {
  const listId = `${input.id}-hits`;
  const onKey = (e: KeyboardEvent) => {
    if (hits.length === 0 || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    e.preventDefault();
    setActive(step(hitEntries(hits), active, e.key === "ArrowDown" ? 1 : -1));
  };
  const open = hits.length > 0;
  return (
    <>
      <label className="os-fmt-field" htmlFor={input.id}>
        Link
        <FieldMark required={input.required} />
      </label>
      <input
        ref={inputRef}
        className="os-field"
        type="text"
        inputMode="url"
        placeholder="Paste a link or search pages"
        autoComplete="off"
        spellCheck={false}
        role="combobox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-${active}` : undefined}
        {...input}
        onKeyDown={onKey}
      />
      {open ? <MenuList id={listId} className="os-fmt-hits" items={hitEntries(hits)} active={active} onActive={setActive} onPick={(_, i) => onPick(hits[i]!)} label="Pages" /> : null}
      {error ? <p id={`${input.id}-error`} className="os-fmt-error" role="alert">{error}</p> : null}
    </>
  );
}

function TitleButton({ fetching, onClick }: { fetching: boolean; onClick(): void }) {
  return (
    <button type="button" className="os-fmt-textbtn" onClick={onClick} disabled={fetching}>
      {fetching ? <LoaderCircle size={12} strokeWidth={2} aria-hidden="true" /> : null}
      {fetching ? "Fetching title…" : "Use page title"}
    </button>
  );
}

function FormActions({ existing, onRemove, onCancel, onApply }: { existing: boolean; onRemove(): void; onCancel(): void; onApply(): void }) {
  return (
    <div className="os-fmt-actions">
      {existing ? (
        <button type="button" className="btn ghost os-fmt-danger" onClick={onRemove}>
          <Unlink size={14} strokeWidth={2} aria-hidden="true" />
          Remove
        </button>
      ) : null}
      <span className="os-fmt-spacer" />
      <button type="button" className="btn ghost" onClick={onCancel}>Cancel</button>
      <button type="button" className="btn primary" onClick={onApply}>{existing ? "Save" : "Add link"}</button>
    </div>
  );
}

function useTitleFill(p: LinkFormProps, url: string, setText: (title: string) => void, textRef: RefObject<HTMLInputElement | null>, refuse: (raw: string, fallback: string) => void) {
  const [note, setNote] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const fill = () => {
    const href = normalizeHref(url);
    if (!href) return refuse(url, "Enter a web address first");
    if (isPerViewerLink(href)) return setNote("Links to this server show each reader the title they can see.");
    setFetching(true);
    void p.fetchTitle(href).then((title) => {
      setFetching(false);
      if (!title) return setNote("No page title found for this link.");
      setText(title);
      textRef.current?.focus();
    });
  };
  return { note, fetching, fill };
}

interface LinkValues {
  href: string;
  text: string;
}

export function LinkForm(p: LinkFormProps) {
  const textRef = useRef<HTMLInputElement>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  // No draft: the form belongs to a selection in the document, and a link may carry credentials.
  const form = useForm({
    formKey: null,
    initial: { href: p.value.href, text: p.value.bare ? "" : p.value.text },
    rules: {
      href: {
        label: "Link",
        // Needed unless the URL went into Text, which then is the link.
        required: (v) => splitTyped(v.text, v.href).raw === v.href,
        requiredMessage: urlError(""),
        check: (_, v) => {
          const { raw } = splitTyped(v.text, v.href);
          return normalizeHref(raw) ? null : urlError(raw);
        },
      },
    },
    onSubmit: (v: LinkValues) => {
      const { text, raw } = splitTyped(v.text, v.href);
      const href = normalizeHref(raw);
      if (href) p.onApply({ kind: "link", text, href });
    },
  });
  const { href: url, text: typedText } = form.values;
  const [active, setActive] = useState(0);
  const hits = usePageSearch(p.services, url);
  /** A value with credentials leaves no field holding them; the message never repeats the value. */
  const refuse = (raw: string, fallback: string) => {
    if (hasUserinfo(raw)) form.patch(hasUserinfo(typedText) ? { href: "", text: "" } : { href: "" });
    form.setError("href", hasUserinfo(raw) ? USERINFO_ERROR : fallback);
    urlRef.current?.focus();
  };
  const title = useTitleFill(p, url, (t) => form.set("text", t), textRef, refuse);
  useEffect(() => {
    if (p.value.refused) form.setError("href", USERINFO_ERROR);
    const first = p.value.existing && p.value.text.trim() === "" && p.value.href ? textRef : urlRef;
    return focusWhenShown(() => first.current, true);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- runs once, on mount
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // oxlint-disable-next-line react/exhaustive-effect-dependencies, react/set-state-in-effect -- listed on purpose to re-run when they change; resets local state when its input changes
  useEffect(() => setActive(0), [hits]);

  const pick = (hit: PageHit) => p.onApply({ kind: "page", text: typedText, page: hit });
  const apply = () => {
    const { raw } = splitTyped(typedText, url);
    if (hasUserinfo(raw)) return refuse(raw, urlError(raw));
    void form.submit();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || !(e.target instanceof HTMLInputElement)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.target === urlRef.current && hits[active]) pick(hits[active]);
    else apply();
  };
  const text = form.input("text");

  return (
    <form {...form.formProps} className="os-fmt-form" role="group" aria-label={p.value.existing ? "Edit link" : "Add link"} onKeyDown={onKey}>
      <UrlField inputRef={urlRef} input={form.input("href")} hits={hits} active={active} setActive={setActive} error={form.errors.href} onPick={pick} />
      <div className="os-fmt-labelrow">
        <label className="os-fmt-field" htmlFor={text.id}>
          Text
          <FieldMark required={text.required} />
        </label>
        <TitleButton fetching={title.fetching} onClick={title.fill} />
      </div>
      <input ref={textRef} className="os-field" type="text" placeholder="Page title (automatic)" autoComplete="off" {...text} />
      {title.note ? <p className="os-fmt-note" role="status">{title.note}</p> : null}
      <FormActions existing={p.value.existing} onRemove={p.onRemove} onCancel={p.onCancel} onApply={apply} />
    </form>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
