import { useEffect, useState } from "react";
import { useRouter } from "../../shell/router";
import { Button, EmptyState } from "../../ui";
import { docsApi } from "./api";
import { errorMessage, formatDate, LoadingState } from "./shared";
import type { Page, Space } from "./types";

export function Trash() {
  const { navigate } = useRouter();
  const [loaded, setLoaded] = useState<{ round: number; pages: Page[]; spaces: Space[]; error: string } | null>(null);
  const [actionError, setActionError] = useState("");
  const [busyId, setBusyId] = useState("");
  const [round, setRound] = useState(0);
  const loading = loaded?.round !== round;
  const pages = loading ? [] : loaded.pages;
  const spaces = loading ? [] : loaded.spaces;
  const error = actionError || (loading ? "" : loaded.error);

  useEffect(() => {
    let active = true;
    Promise.all([docsApi.trash(), docsApi.spaces()]).then(([items, spaceList]) => {
      if (active) setLoaded({ round, pages: items, spaces: spaceList, error: "" });
    }).catch((failure: unknown) => {
      if (active) setLoaded({ round, pages: [], spaces: [], error: errorMessage(failure) });
    });
    return () => { active = false; };
  }, [round]);

  const restore = async (page: Page) => {
    setBusyId(page.id);
    setActionError("");
    try { await docsApi.restoreTrash(page.id); setLoaded((current) => current ? { ...current, pages: current.pages.filter((item) => item.id !== page.id) } : current); }
    catch (failure) { setActionError(errorMessage(failure)); }
    finally { setBusyId(""); }
  };

  const purge = async (page: Page) => {
    if (!window.confirm(`Permanently delete “${page.title}”? This cannot be undone.`)) return;
    setBusyId(page.id);
    setActionError("");
    try { await docsApi.purgeTrash(page.id); setLoaded((current) => current ? { ...current, pages: current.pages.filter((item) => item.id !== page.id) } : current); }
    catch (failure) { setActionError(errorMessage(failure)); }
    finally { setBusyId(""); }
  };

  return (
    <div className="docs-module docs-trash-page">
      <div className="docs-breadcrumb"><button type="button" onClick={() => navigate("/docs")}>Docs</button><span>/</span><span>Trash</span></div>
      <header className="docs-page-header"><div><div className="docs-eyebrow">RECYCLE BIN</div><h1>Trash</h1><p>Restore pages or remove them permanently.</p></div></header>
      {error && <div className="docs-message docs-message--error" role="alert">{error}<Button size="sm" onClick={() => setRound((n) => n + 1)}>Retry</Button></div>}
      {loading ? <LoadingState /> : pages.length ? <div className="docs-trash-list">{pages.map((page) => <div className="docs-trash-row" key={page.id}>
        <span className="docs-page-row__glyph">▤</span><span className="docs-page-row__main"><strong>{page.title || "Untitled page"}</strong><small>{spaces.find((space) => space.id === page.space_id)?.name ?? "Space"} · deleted {page.deleted_at ? formatDate(page.deleted_at) : "recently"}</small></span>
        <Button size="sm" busy={busyId === page.id} onClick={() => void restore(page)}>Restore</Button><Button size="sm" variant="danger" disabled={busyId === page.id} onClick={() => void purge(page)}>Delete permanently</Button>
      </div>)}</div> : <EmptyState title="Trash is empty" body="Pages you remove from a space will appear here." />}
    </div>
  );
}
