// One version of the page, read-only, laid over the body: as it was (DocStatic), or compared with the page now
// (the editor's DocDiff; the server's block diff only if that code fails to load). Edit access can restore it.

import { useEffect, useLayoutEffect, useRef, useState, type ComponentType, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, X } from "lucide-react";
import { asConnectError } from "../../../host/connect";
import { CUT_WHY, sayError } from "../../../data/codeWords";
import { Button, ConfirmDialog } from "../../../host/ui";
import { FormDialog as SharedFormDialog, useForm } from "../../../../../ui";
import { withWords } from "../../../host/connect";
import { useDocsQuery } from "../../../data/hooks";
import { paths } from "../../../data/client";
import { docs } from "../../../data/store";
import { atLeast, writeStored, type BlockChange, type Page, type Version, type VersionDiff, type VersionFull } from "../../../data/types";
import { loadEditor, type DocServices, type DocStaticProps } from "../../../shell/editorApi";
import { Ago, Skeleton } from "../../../shell/ui";
import { kindWord, RailError, versionAuthor, versionTitle } from "./words";
import { restoreVersion, unnameVersion } from "./writes";
import { useDocsPerson } from "../../../data/person";

const IMMUTABLE = { maxAgeMs: 86_400_000 };

/** DocDiff as the editor's entry exports it (a lazy wrapper over editor/diff/DocDiff.tsx). */
interface FullDiffProps {
  before: unknown;
  after: unknown;
  width: Page["width"];
  services?: Partial<DocServices>;
  pageId?: string;
  changesOnly?: boolean;
  summary?: boolean;
}
type StaticWithDiff = { DocStatic: ComponentType<DocStaticProps>; DocDiff?: ComponentType<FullDiffProps> };

export interface VersionViewProps {
  page: Page;
  version: Version;
  /** The page's services (file and image addresses) for rendering the old content. */
  services?: Partial<DocServices>;
  onClose(): void;
  /** `saving`: the server holds it live but hasn't stored it yet (202, `stored: false`). */
  onRestored(n: number, saving: boolean): void;
  /** The version as it is once its name was taken off. */
  onUnnamed?(version: Version): void;
}

/** Asks before taking a version's name off; the version itself stays in the history. */
function UnnameVersion({ pageId, version, onClose, onUnnamed }: { pageId: string; version: Version; onClose(): void; onUnnamed(v: Version): void }) {
  const form = useForm({
    formKey: null,
    initial: {},
    onSubmit: async () => {
      try {
        return await unnameVersion(pageId, version.number);
      } catch (x) {
        throw withWords(x, sayError(x, "Couldn't remove the name."));
      }
    },
    onSuccess: (v) => (onClose(), onUnnamed(v)),
  });
  return (
    <SharedFormDialog
      danger
      form={form}
      title={`Remove the name “${versionTitle(version)}”?`}
      description={`The version stays in the history as version ${version.number}. Only its name goes.`}
      submit="Remove name"
      onClose={onClose}
    />
  );
}

export function VersionView({ page, version, services, onClose, onRestored, onUnnamed }: VersionViewProps) {
  const anchor = useRef<HTMLSpanElement | null>(null);
  const heading = useRef<HTMLHeadingElement | null>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [compare, setCompare] = useState(false);
  const [asking, setAsking] = useState(false);
  const [unnaming, setUnnaming] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const full = useDocsQuery<VersionFull>(paths.version(page.id, version.number), undefined, IMMUTABLE);
  useLayoutEffect(() => setHost(anchor.current?.closest(".dx-page")?.querySelector<HTMLElement>(".dx-page-main") ?? null), []);
  useScrollAside(host);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  useEffect(() => heading.current?.focus({ preventScroll: true }), [host, version.number]);
  const key = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
  };
  const restore = async () => {
    setProblem(null);
    let saving = false;
    try {
      saving = !writeStored(await restoreVersion(page.id, version.number));
    } catch (e) {
      setAsking(false);
      return setProblem(restoreWords(e));
    }
    setAsking(false);
    onRestored(version.number, saving);
  };
  const title = versionTitle(version);
  const view = (
    <section className="dx-version" data-os-popover="" role="region" aria-label={title} onKeyDown={key}>
      <header className="dx-version-head">
        <div className="dx-version-name">
          <h2 tabIndex={-1} ref={heading}>{title}</h2>
          <span className="dx-version-meta">
            {kindWord(version)} · {versionAuthor(version)} · <Ago ts={version.created_at} />
          </span>
        </div>
        <Button size="sm" aria-pressed={compare} onClick={() => setCompare(!compare)}>{compare ? "Show this version" : "Compare with current"}</Button>
        {atLeast(page.my_level, "edit") && (
          <Button size="sm" disabled={!!page.cut} title={page.cut ? `${CUT_WHY}, so it can't be restored.` : undefined} onClick={() => setAsking(true)}>Restore this version</Button>
        )}
        {atLeast(page.my_level, "edit") && version.label && (
          <Button size="sm" onClick={() => setUnnaming(true)}>Remove name</Button>
        )}
        <button type="button" className="btn ghost icon" aria-label="Close version" title="Close (Esc)" onClick={onClose}>
          <X size={15} aria-hidden />
        </button>
      </header>
      {problem && (
        <p className="dx-notice" role="alert">
          <AlertCircle size={14} aria-hidden />
          <span>{problem}</span>
        </p>
      )}
      <div className="dx-version-body">
        {!full.data && full.error && <RailError what="this version" retry={() => void full.refresh()} />}
        {!full.data && !full.error && <Skeleton rows={8} />}
        {full.data && (compare ? <Compare page={page} version={full.data} services={services} /> : <AsItWas page={page} doc={full.data.content} services={services} />)}
      </div>
      <ConfirmDialog
        open={asking}
        title={`Restore “${title}”?`}
        message="The page goes back to this version for everyone. What's there now is saved as a version first, so you can switch back."
        confirmLabel="Restore"
        onConfirm={restore}
        onCancel={() => setAsking(false)}
      />
    </section>
  );
  return (
    <>
      <span ref={anchor} hidden />
      {host ? createPortal(view, host) : view}
      {unnaming && <UnnameVersion pageId={page.id} version={version} onClose={() => setUnnaming(false)} onUnnamed={(v) => onUnnamed?.(v)} />}
    </>
  );
}

/** Why a restore didn't happen: the page moved on meanwhile (stale rev), it's too large to read whole, or else. */
function restoreWords(e: unknown): string {
  if (asConnectError(e).code === "docs_stale_rev") return "The page changed while you were looking, so nothing was restored. Compare again, then restore if you still want to.";
  return sayError(e, "It wasn't restored. Try again.");
}

/** While the overlay is up the page scrolls from its top; closing puts the reader back where they were. */
function useScrollAside(host: HTMLElement | null) {
  useEffect(() => {
    const scroller = host?.closest<HTMLElement>(".dx-page");
    if (!scroller) return;
    const was = scroller.scrollTop;
    scroller.scrollTop = 0;
    return () => void (scroller.scrollTop = was);
  }, [host]);
}

/** The editor's entry (DocStatic, DocDiff), or `failed` when its code didn't load. Not the Tiptap chunk. */
function useStaticModule(): { mod: StaticWithDiff | null; failed: boolean } {
  const [st, setSt] = useState<{ mod: StaticWithDiff | null; failed: boolean }>({ mod: null, failed: false });
  useEffect(() => {
    let on = true;
    void loadEditor().then((m) => on && setSt({ mod: m as unknown as StaticWithDiff, failed: false }), () => on && setSt({ mod: null, failed: true }));
    return () => void (on = false);
  }, []);
  return st;
}

function AsItWas({ page, doc, services }: { page: Page; doc: unknown; services?: Partial<DocServices> }) {
  const { mod, failed } = useStaticModule();
  const person = useDocsPerson();
  if (failed) return <p className="dx-rail-empty">This version can't be shown right now. Reload the page and try again.</p>;
  if (!mod) return <Skeleton rows={8} />;
  const Static = mod.DocStatic;
  return <Static doc={doc} width={page.width} pageId={page.id} services={services} person={person} className="dx-version-doc" />;
}

function Compare({ page, version, services }: { page: Page; version: VersionFull; services?: Partial<DocServices> }) {
  const { mod, failed } = useStaticModule();
  if (failed || (mod && !mod.DocDiff)) return <BlockDiff page={page} n={version.number} />;
  if (!mod?.DocDiff) return <Skeleton rows={6} />;
  return <EditorDiff page={page} before={version.content} Diff={mod.DocDiff} services={services} />;
}

/** The editor's diff of this version against the page's content now (moves, word changes, unchanged runs folded). */
function EditorDiff({ page, before, Diff, services }: { page: Page; before: unknown; Diff: ComponentType<FullDiffProps>; services?: Partial<DocServices> }) {
  const now = useDocsQuery(`${paths.page(page.id)}?format=json&visit=false`, () => docs().pageAs(page.id, "json"));
  if (!now.data) return now.error ? <RailError what="the page now" retry={() => void now.refresh()} /> : <Skeleton rows={6} />;
  return <Diff before={before} after={now.data.content} width={page.width} pageId={page.id} services={services} />;
}

const CHANGE: Record<BlockChange["kind"], string> = { added: "Added", removed: "Removed", changed: "Changed", moved: "Moved" };

/** The server's diff against the page now: one row per changed block, insertions underlined, deletions struck. */
function BlockDiff({ page, n }: { page: Page; n: number }) {
  const q = useDocsQuery<VersionDiff>(paths.diff(page.id, n, "head"));
  if (!q.data) return q.error ? <RailError what="the changes" retry={() => void q.refresh()} /> : <Skeleton rows={6} />;
  const { changes, title_changed, cut } = q.data;
  const partial = cut ? <p className="dx-rail-empty">Only the first part of the page was compared: it's larger than Docs reads whole.</p> : null;
  if (!changes.length && !title_changed) return partial ?? <p className="dx-rail-empty">No differences: the page is the same as this version.</p>;
  return (
    <div className="dx-diff">
      <p className="dx-diff-sum">
        {changes.length === 1 ? "1 block differs" : `${changes.length} blocks differ`} from the page now{title_changed ? ", and the title changed" : ""}.
      </p>
      {partial}
      <ol className="dx-diff-list">
        {changes.map((c, i) => (
          <li key={`${c.block_id}:${i}`} className="dx-diff-row">
            <span className="dx-diff-kind">{Object.hasOwn(CHANGE, c.kind) ? CHANGE[c.kind] : "Changed"}</span>
            <p className="dx-diff-text">{changeText(c)}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}

type Node = { text?: string; content?: Node[] };
const textOf = (n: unknown): string => {
  const x = (n ?? {}) as Node;
  return typeof x.text === "string" ? x.text : (x.content ?? []).map(textOf).join(" ").replace(/\s+/g, " ").trim();
};

function changeText(c: BlockChange): ReactNode {
  if (c.kind === "changed" && c.text?.length) return c.text.map(([op, s], i) => (op === "+" ? <ins key={i}>{s}</ins> : op === "-" ? <del key={i}>{s}</del> : <span key={i}>{s}</span>));
  if (c.kind === "added") return <ins>{textOf(c.after) || "An empty block"}</ins>;
  if (c.kind === "removed") return <del>{textOf(c.before) || "An empty block"}</del>;
  return textOf(c.after ?? c.before) || "A block without text";
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
