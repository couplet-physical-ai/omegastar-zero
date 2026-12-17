// The page's versions, newest first: who made each and when, and what kind it is. Picking one shows it over the
// body (VersionView), where it can be compared with the page now or restored. Edit access can name the current one.

import { memo, useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { type FieldBinding, FieldError, formKey, useForm } from "../../../../../ui";
import { Button } from "../../../host/ui";
import { routeMissing, useDocsQuery } from "../../../data/hooks";
import { paths } from "../../../data/client";
import { docs } from "../../../data/store";
import { CUT_WHY, sayError } from "../../../data/codeWords";
import { atLeast, type ListOut, type Page, type Version } from "../../../data/types";
import type { DocServices } from "../../../shell/editorApi";
import { Ago, Skeleton } from "../../../shell/ui";
import { nameVersion } from "./writes";
import { withWords } from "../../../host/connect";
import { versionLabel } from "../../../rules";
import { useStoring } from "./storing";
import { VersionView } from "./VersionView";
import { kindWord, RailError, versionAuthor, versionTitle } from "./words";

export function History({ page, services }: { page: Page; services?: Partial<DocServices> }) {
  const q = useDocsQuery<ListOut<Version>>(paths.versions(page.id));
  const [older, setOlder] = useState<{ items: Version[]; cursor: string | null; busy: boolean; failed: boolean }>({ items: [], cursor: null, busy: false, failed: false });
  const [picked, setPicked] = useState<Version | null>(null);
  const storing = useStoring(page.id);
  const rows = useRef<HTMLUListElement | null>(null);
  // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes, as in the Folio source
  useEffect(() => setOlder({ items: [], cursor: q.data?.next_cursor ?? null, busy: false, failed: false }), [q.data]);
  const loadOlder = async () => {
    if (!older.cursor || older.busy) return;
    setOlder((o) => ({ ...o, busy: true, failed: false }));
    try {
      const r = await docs().get<ListOut<Version>>(`${paths.versions(page.id)}?cursor=${encodeURIComponent(older.cursor)}`);
      setOlder((o) => ({ items: [...o.items, ...r.items], cursor: r.next_cursor, busy: false, failed: false }));
    } catch {
      setOlder((o) => ({ ...o, busy: false, failed: true }));
    }
  };
  const close = useCallback(() => {
    const n = picked?.number;
    setPicked(null);
    rows.current?.querySelector<HTMLElement>(`[data-version="${n}"]`)?.focus();
  }, [picked]);
  const versions = [...(q.data?.items ?? []), ...older.items];
  if (routeMissing(q)) return <p className="dx-rail-empty">History isn't available here yet.</p>;
  return (
    <div className="dx-history">
      {atLeast(page.my_level, "edit") && <NameVersion pageId={page.id} cut={!!page.cut} />}
      {q.loading && <Skeleton rows={5} />}
      {!q.data && q.error && <RailError what="the history" retry={() => void q.refresh()} />}
      {q.data && !versions.length && <p className="dx-rail-empty">No versions yet. Docs keeps one when you pause editing for a while, and whenever you name one.</p>}
      {versions.length > 0 && (
        <ul className="dx-versions" ref={rows} aria-label="Versions, newest first">
          {versions.map((v) => <VersionRow key={v.number} v={v} on={picked?.number === v.number} onPick={setPicked} />)}
        </ul>
      )}
      {older.cursor && (
        <Button size="sm" variant="ghost" className="dx-more" pending={older.busy} onClick={() => void loadOlder()}>
          Show older versions
        </Button>
      )}
      {older.failed && <p className="dx-rail-note" role="status">Couldn't load older versions. Try again.</p>}
      <StoringLine state={storing.state} onCheck={storing.check} />
      {picked && <VersionView page={page} version={picked} services={services} onClose={close} onUnnamed={setPicked} onRestored={(_n, still) => (setPicked(null), still && storing.start(page.content_rev))} />}
    </div>
  );
}

const VersionRow = memo(function VersionRow({ v, on, onPick }: { v: Version; on: boolean; onPick(v: Version): void }) {
  return (
    <li>
      <button type="button" className="dx-version-row" data-version={v.number} aria-pressed={on} onClick={() => onPick(v)}>
        <span className="dx-version-title">{versionTitle(v)}</span>
        <span className="dx-version-meta">
          {kindWord(v)} · {versionAuthor(v)} · <Ago ts={v.created_at} />
        </span>
      </button>
    </li>
  );
});

function NameVersion({ pageId, cut }: { pageId: string; cut: boolean }) {
  const [naming, setNaming] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  if (!naming) {
    return (
      <div className="dx-name-version">
        <Button size="sm" disabled={cut} title={cut ? `${CUT_WHY}, so it can't be versioned.` : undefined} onClick={() => (setNaming(true), setSaved(null))}>Name this version</Button>
        {saved && <span className="dx-rail-note" role="status">{saved}</span>}
      </div>
    );
  }
  return <NameForm pageId={pageId} onClose={() => setNaming(false)} onSaved={(v) => (setSaved(`Saved as “${versionTitle(v)}”`), setNaming(false))} />;
}

function NameForm({ pageId, onClose, onSaved }: { pageId: string; onClose(): void; onSaved(v: Version): void }) {
  const form = useForm({
    formKey: formKey("docs", "version-name", pageId),
    initial: { label: "" },
    // POST /pages/{id}/versions names label in error.fields.
    rules: { label: versionLabel },
    onSubmit: async ({ label }: { label: string }) => {
      try {
        return await nameVersion(pageId, label);
      } catch (x) {
        throw withWords(x, sayError(x, "Couldn't name the version."));
      }
    },
    onSuccess: onSaved,
  });
  const input = form.input("label");
  const cancel = () => (form.discard(), onClose());
  const key = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
  };
  return (
    <form {...form.formProps} className="dx-name-form" onKeyDown={key}>
      <input className="field" autoFocus placeholder="What's in this version?" aria-label="Version name" {...input} />
      {form.errors.label ? (
        <div className="dx-rail-note dx-bad">
          <FieldError field={form.field("label") as FieldBinding} />
        </div>
      ) : null}
      <div className="dx-name-actions">
        <Button size="sm" variant="primary" type="submit" pending={form.submitting} disabled={!input.value.trim()}>Save</Button>
        <Button size="sm" variant="ghost" onClick={cancel}>Cancel</Button>
      </div>
      {form.message && <p className="dx-rail-note dx-bad" role="alert">{form.message}</p>}
    </form>
  );
}

/** "Still saving"; past the bound with nothing stored, what to do: look at the page, restore again if it isn't shown. */
function StoringLine({ state, onCheck }: { state: "saving" | "unsure" | null; onCheck(): void }) {
  if (state === "saving") return <p className="dx-rail-note" role="status">Restored. Omega Star is still saving it.</p>;
  if (!state) return null;
  return (
    <p className="dx-rail-note" role="status">
      Restored, but Omega Star hasn't saved it yet. Check the page. If it doesn't show the version you restored, restore it again.{" "}
      <Button size="sm" variant="ghost" onClick={onCheck}>Check again</Button>
    </p>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
