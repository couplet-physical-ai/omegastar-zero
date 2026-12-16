// Inline atoms: mention, page link, entity link, date, status, emoji, inline math.
// Same DOM in DocStatic and the editor; editing UI lives in impl/features/inline (popovers, never in here).
import { lazy, Suspense, useEffect, type ComponentType, type SyntheticEvent } from "react";
import { Box, Building2, ClipboardList, FileText, Link2, Lock, Package, User } from "./icons";
import type { IconProps } from "./icon";
import { cls, useKit, usePageEvents, type ViewProps } from "./kit";
import { useLookup } from "./cache";
import type { NodeAttrsMap } from "../../schema/types";
import { NOT_ACTIVE, NOT_CONFIRMED, NOT_LINKED } from "../mentionText";

type P<K extends keyof NodeAttrsMap> = ViewProps<NodeAttrsMap[K]>;


/** The person an id names, for this viewer: the stored label is whatever a writer typed, so it never names them. */
function usePerson(id: string | null) {
  const { services } = useKit();
  const key = id && services.searchPeople ? `person:${id}` : null;
  const entry = useLookup(key, () => services.searchPeople!(id!).then((hs) => hs.find((h) => h.id.toLowerCase() === id) ?? null));
  const person = entry?.state === "done" ? entry.value : undefined;
  return { person, lost: entry?.state === "error" || person === null, busy: !!key && (!entry || entry.state === "pending") };
}

const quietWhy = (id: string | null, lost: boolean, inactive: boolean) => (!id ? NOT_LINKED : lost ? NOT_CONFIRMED : inactive ? NOT_ACTIVE : undefined);

export function MentionView({ attrs, selected }: P<"mention">) {
  const { Wrapper } = useKit();
  const { person, lost, busy } = usePerson(attrs.id);
  const why = quietWhy(attrs.id, lost, person?.active === false);
  const name = person?.name || attrs.label || "someone";
  return (
    <Wrapper as="span" className={cls("os-mention", why && "os-mention-none", selected && "is-selected")} title={why} aria-busy={busy || undefined}>
      @{name}
    </Wrapper>
  );
}

type PageState = { noAccess: boolean; missing: boolean; failed: boolean; page: { title: string; space: string; icon?: string | null } | null; title: string };

/** A rejected lookup is a load failure (retried); only the host's null says the page is gone. */
function pageTitle(page: PageState["page"], failed: boolean, missing: boolean): string {
  if (page) return page.title || "Untitled";
  if (missing) return "Page not found";
  return failed ? "Couldn't load page" : "…";
}

/** The viewer's view of a linked page (resolved per viewer, cached; never stored in the doc). */
function usePage(id: string | null): PageState {
  const { services } = useKit();
  const key = id && services.resolvePage ? `page:${id}` : null;
  const entry = useLookup(key, () => services.resolvePage!(id!));
  usePageEvents(id, key);
  const value = entry?.state === "done" ? entry.value : undefined;
  const page = value && !("noAccess" in value) ? value : null;
  const failed = entry?.state === "error";
  const missing = value === null;
  return { noAccess: !!value && "noAccess" in value, missing, failed, page, title: pageTitle(page, failed, missing) };
}

function pageTip({ noAccess, missing, failed, page, title }: PageState): string | undefined {
  if (noAccess) return "You don't have access to this page. Click to request access.";
  if (missing) return "This page was deleted or isn't available to you";
  if (failed) return "Couldn't load this page's title right now";
  return page?.space ? `${title} · ${page.space}` : undefined;
}

export function PageLinkView({ attrs, selected }: P<"pageLink">) {
  const { Wrapper, services } = useKit();
  const id = attrs.pageId;
  const st = usePage(id);
  const { noAccess, page, title } = st;
  const open = (e: React.MouseEvent) => {
    if (!id) return;
    e.preventDefault();
    if (noAccess) services.requestAccess?.(id);
    else services.openPage?.(id, attrs.targetBlockId ? `b-${attrs.targetBlockId}` : undefined, { newTab: e.metaKey || e.ctrlKey });
  };
  const icon = noAccess ? <Lock size={12} /> : page?.icon || <FileText size={12} />;
  return (
    <Wrapper as="span" className={cls("os-pagelink", noAccess && "is-locked", selected && "is-selected")} data-page-id={id ?? undefined}>
      <a href={id ? `#pg-${id}` : undefined} onClick={open} draggable={false} title={pageTip(st)}>
        <span className="os-pagelink-icon" aria-hidden="true">{icon}</span>
        <span className="os-pagelink-title">{noAccess ? "No access" : title}</span>
      </a>
    </Wrapper>
  );
}

/** Glyph per record kind (matched on a word of the kind; unknown kinds get a box). */
const KIND_GLYPHS: [RegExp, ComponentType<IconProps>][] = [
  [/order|purchase|invoice|ncr|step|commission|shipment/, ClipboardList],
  [/part|lot|serial|bom|tool|machine|asset|vehicle/, Package],
  [/site|station|location|building/, Building2],
  [/person|people|user|agent/, User],
  [/document|blob|doc/, FileText],
];

export function kindGlyph(kind: string | null): ComponentType<IconProps> {
  if (!kind) return Link2;
  return KIND_GLYPHS.find(([re]) => re.test(kind))?.[1] ?? Box;
}

/** The record's current title for this viewer, else the label stored with the link. */
function entityTitle(found: { title: string } | null, attrs: NodeAttrsMap["entityLink"]): string {
  return found ? found.title : attrs.label || attrs.id || "Unknown";
}

export function EntityLinkView({ attrs, selected }: P<"entityLink">) {
  const { Wrapper, services } = useKit();
  const ok = !!attrs.kind && !!attrs.id;
  const key = ok && services.resolveEntity ? `entity:${attrs.kind}:${attrs.id}` : null;
  const entry = useLookup(key, () => services.resolveEntity!(attrs.kind!, attrs.id!));
  const title = entityTitle(entry?.state === "done" ? entry.value : null, attrs);
  const Glyph = kindGlyph(attrs.kind);
  const open = (e: React.MouseEvent) => {
    e.preventDefault();
    if (ok) services.openEntity?.(attrs.kind!, attrs.id!);
  };
  return (
    <Wrapper as="span" className={cls("os-entitylink", selected && "is-selected")} data-kind={attrs.kind ?? undefined}>
      <a href={ok ? `#e-${attrs.kind}-${attrs.id}` : undefined} onClick={open} draggable={false}>
        {/* oxlint-disable-next-line react/static-components -- picks an existing icon component, defines none */}
        <span className="os-pagelink-icon" aria-hidden="true"><Glyph size={12} /></span>
        <span className="os-pagelink-title">{title}</span>
      </a>
    </Wrapper>
  );
}

/** A `YYYY-MM-DD` day as a local Date (no UTC drift), or null when malformed. */
export function parseIsoDate(iso: string | null | undefined): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? "");
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getMonth() === Number(m[2]) - 1 ? d : null;
}

export function formatDate(iso: string | null): string {
  const d = parseIsoDate(iso);
  if (!d) return iso || "No date";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

let tip: ((iso: string | null) => string) | undefined;
let tipLoading: Promise<unknown> | undefined;
/** The tooltip code is a lazy chunk, loaded once a date paints (again after a failed load). */
const loadTip = () => (tipLoading ??= import("./dateTip").then((m) => (tip = m.default(parseIsoDate)), () => (tipLoading = undefined)));

/** The relative tooltip depends on today, so it is set when someone reaches the date (hover, focus, keyboard
 * selection in the editor): the markup itself stays deterministic. The visible text is the full date. */
function setTip(el: HTMLElement | null) {
  void loadTip().then(() => {
    if (tip && el) el.title = tip(el.getAttribute("datetime"));
  });
}
const tipOn = (e: SyntheticEvent<HTMLElement>) => setTip(e.currentTarget);

export function DateView({ attrs, selected }: P<"date">) {
  const { Wrapper } = useKit();
  useEffect(() => void loadTip(), []);
  return (
    <Wrapper as="span" className={cls("os-date", selected && "is-selected")}>
      <time ref={selected ? (el) => setTip(el) : undefined} dateTime={attrs.date ?? undefined} onMouseEnter={tipOn} onFocus={tipOn}>
        {formatDate(attrs.date)}
      </time>
    </Wrapper>
  );
}

export function StatusView({ attrs, selected }: P<"status">) {
  const { Wrapper } = useKit();
  return (
    <Wrapper as="span" className={cls("os-status", selected && "is-selected", !attrs.text && "is-empty")} data-tone={attrs.tone}>
      <span className="os-status-dot" aria-hidden="true" />
      <span className="os-status-text">{attrs.text || "Set status"}</span>
    </Wrapper>
  );
}

/** No character: the ▫ glyph, marked `is-empty` so a real ▫ emoji stays distinguishable (server reads it back). */
export function EmojiView({ attrs, selected }: P<"emoji">) {
  const { Wrapper } = useKit();
  return (
    <Wrapper as="span" className={cls("os-emoji", !attrs.char && "is-empty", selected && "is-selected")} role="img" aria-label={attrs.name ?? undefined} title={attrs.name ? `:${attrs.name}:` : undefined}>
      {attrs.char || "▫"}
    </Wrapper>
  );
}

const Katex = lazy(() => import("./katex"));

export function MathView({ attrs, selected }: P<"math">) {
  const { Wrapper } = useKit();
  const tex = attrs.latex || "";
  return (
    <Wrapper as="span" className={cls("os-math", selected && "is-selected", !tex && "is-empty")} data-latex={tex}>
      {tex ? (
        <Suspense fallback={<span className="os-math-src">{tex}</span>}>
          <Katex tex={tex} display={false} />
        </Suspense>
      ) : (
        <span className="os-math-src">TeX</span>
      )}
    </Wrapper>
  );
}
