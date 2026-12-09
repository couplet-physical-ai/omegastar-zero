import { useEffect, useMemo, useState } from "react";
import { useRouter } from "../../shell/router";
import { Button, EmptyState } from "../../ui";
import { docsApi } from "./api";
import { compareContent } from "./content";
import { Author, errorMessage, formatDate, LoadingState } from "./shared";
import type { Page, Revision } from "./types";

export function History({ pageId }: { pageId: string }) {
  const { navigate } = useRouter();
  const [loaded, setLoaded] = useState<{ pageId: string; page: Page | null; revisions: Revision[]; selected: number | null; error: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const loading = loaded?.pageId !== pageId;
  const page = loading ? null : loaded.page;
  const revisions = loading ? [] : loaded.revisions;
  const selected = loading ? null : loaded.selected;
  const error = actionError || (loading ? "" : loaded.error);

  useEffect(() => {
    let active = true;
    Promise.all([docsApi.page(pageId), docsApi.revisions(pageId)]).then(([pageView, history]) => {
      const first = history.find((entry) => !entry.current) ?? history[0];
      if (active) setLoaded({ pageId, page: pageView.page, revisions: history, selected: first?.version ?? null, error: "" });
    }).catch((failure: unknown) => {
      if (active) setLoaded({ pageId, page: null, revisions: [], selected: null, error: errorMessage(failure) });
    });
    return () => { active = false; };
  }, [pageId]);

  const revision = revisions.find((entry) => entry.version === selected) ?? null;
  const rows = useMemo(() => page && revision ? compareContent(revision.content, page.content) : [], [page, revision]);

  const restore = async () => {
    if (!revision) return;
    setBusy(true);
    setActionError("");
    try {
      await docsApi.restoreRevision(pageId, revision.version);
      navigate(`/docs/pages/${encodeURIComponent(pageId)}`);
    } catch (failure) { setActionError(errorMessage(failure)); }
    finally { setBusy(false); }
  };

  if (loading) return <div className="docs-module"><LoadingState label="Loading history" /></div>;
  if (!page || error) return <div className="docs-module"><EmptyState title="History unavailable" body={error || "This page could not be found."} action={<Button onClick={() => navigate(`/docs/pages/${encodeURIComponent(pageId)}`)}>Back to page</Button>} /></div>;
  return (
    <div className="docs-module docs-history-page">
      <div className="docs-breadcrumb"><button type="button" onClick={() => navigate("/docs")}>Docs</button><span>/</span><button type="button" onClick={() => navigate(`/docs/pages/${encodeURIComponent(page.id)}`)}>{page.title}</button><span>/</span><span>History</span></div>
      <header className="docs-page-header"><div><div className="docs-eyebrow">PAGE HISTORY</div><h1>History</h1><p>Review saved versions of “{page.title}”.</p></div></header>
      {error && <p className="docs-message docs-message--error" role="alert">{error}</p>}
      <div className="docs-history-layout">
        <aside className="docs-history-list" aria-label="Page revisions">
          {revisions.map((entry) => <button key={entry.version} type="button" className={`docs-history-item${entry.version === selected ? " is-active" : ""}`} onClick={() => setLoaded((current) => current?.pageId === pageId ? { ...current, selected: entry.version } : current)}>
            <strong>Version {entry.version}{entry.current && <span className="docs-history-item__current"> · Current</span>}</strong><span>{formatDate(entry.created_at)}</span><Author person={entry.author} size={18} /><small>{entry.title}</small>
          </button>)}
          {!revisions.length && <p className="docs-muted">No saved revisions yet.</p>}
        </aside>
        <section className="docs-history-preview">
          {revision ? <>
            <div className="docs-history-preview__heading"><div><h2>Version {revision.version}{revision.current ? " (current)" : ""}</h2><p>{revision.title} · {formatDate(revision.created_at)} · <Author person={revision.author} size={18} /></p></div>{!revision.current && <Button variant="primary" busy={busy} onClick={() => void restore()}>Restore this version</Button>}</div>
            <div className="docs-diff" aria-label="Revision comparison">
              <div className="docs-diff__column"><h3>Selected version</h3>{rows.map((row, index) => <p className={row.changed ? "is-changed" : ""} key={`old-${index}`}>{row.before || " "}</p>)}</div>
              <div className="docs-diff__column"><h3>Current version</h3>{rows.map((row, index) => <p className={row.changed ? "is-changed" : ""} key={`new-${index}`}>{row.after || " "}</p>)}</div>
            </div>
          </> : <EmptyState title="No revision selected" body="Choose a version to preview it." />}
        </section>
      </div>
    </div>
  );
}
