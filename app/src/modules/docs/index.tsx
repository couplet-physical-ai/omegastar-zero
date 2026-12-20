// The Docs module: the space column (switcher, starred, recent, the page tree, templates, trash) beside the view
// the route names. Routes: /docs, /docs/spaces/{key}, /docs/pages/{id} (#b-… / #h-…), /docs/pages/{id}/history,
// /docs/search, /docs/trash, /docs/templates and /docs/d/{id}. Older page links resolve through refOfPath.

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type KeyboardEvent } from "react";
import { PanelLeft } from "lucide-react";
import { PageHeader, useToast } from "../../ui";
import { useSession } from "../../shell/session";
import { useRouter } from "../../shell/router";
import { bindDocsPerson } from "./host/docsHost";
import { docsPathOf, refOfPath } from "./host/deepLink";
import type { PageProps, PageRef, Session } from "./host/omega";
import { docsTrail, go, onToast, watchTrail } from "./host/shell";
import { useDocsTitle } from "./host/title";
import { useDocsEvents } from "./data/hooks";
import { DocsSidebarBody } from "./shell/sidebar/DocsSidebarBody";
import { followAddress, loadedAt, openPage } from "./pages/page/open";
import { PageLoading } from "./pages/page/PageLoading";
import "./host/tokens.css";
import "./docs.css";

/** A QA build (`vite build --mode docs-mock`) talks to the in-memory server; other builds leave it out. */
const mock: Promise<unknown> | null = import.meta.env.MODE === "docs-mock" ? import("./shell/dev/mock").then((m) => m.installMock()) : null;

// A move to a page (a click, the back button) starts opening it in the same tick, before any view renders.
followAddress();

const VIEWS: Record<string, ComponentType<PageProps>> = {
  "docs.home": lazy(() => import("./pages/home/DocsHomePage")),
  "docs.space": lazy(() => import("./pages/space/DocsSpacePage")),
  "docs.page": lazy(() => import("./pages/page/DocsPage")),
  "docs.search": lazy(() => import("./pages/search/DocsSearchPage")),
  "docs.trash": lazy(() => import("./pages/trash/DocsTrashPage")),
  "docs.templates": lazy(() => import("./pages/templates/DocsTemplatesPage")),
};

/** Views that list things carry the shared page header over the whole of Docs; a page and its editor keep their height. */
const BANDED: ReadonlySet<string> = new Set(["docs.home", "docs.space", "docs.search", "docs.trash", "docs.templates"]);

const actions = {
  call: async (_op: "tab_open", a: { page: PageRef }) => {
    go(docsPathOf(a.page));
    return null;
  },
};

function useHere(path: string): PageRef {
  const [loc, setLoc] = useState(() => ({ search: location.search, hash: location.hash }));
  useEffect(() => {
    const on = () => setLoc({ search: location.search, hash: location.hash });
    addEventListener("popstate", on);
    addEventListener("hashchange", on);
    return () => {
      removeEventListener("popstate", on);
      removeEventListener("hashchange", on);
    };
  }, []);
  // The location is read with the path, which the router keeps.
  return useMemo(() => refOfPath(path, loc.search, loc.hash) ?? { kind: "docs.missing" }, [path, loc]);
}

/** Where the view in front is: its space, its parent pages, itself. */
function Trail() {
  const crumbs = useSyncExternalStore(watchTrail, docsTrail) ?? [];
  if (!crumbs.length) return null;
  return (
    <nav aria-label="Breadcrumb">
      <ol className="docs-trail">
        {crumbs.map((c, i) => (
          <li key={`${i}-${c.label}`}>
            {c.to && i < crumbs.length - 1 ? (
              <a href={docsPathOf(c.to)} onClick={(e) => (e.preventDefault(), go(docsPathOf(c.to!)))}>
                {c.label}
              </a>
            ) : (
              <span aria-current={i === crumbs.length - 1 ? "page" : undefined}>{c.label}</span>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

function ToastBridge() {
  const toast = useToast();
  useEffect(() => onToast((t) => toast({ message: t.title, hint: t.body })), [toast]);
  return null;
}

export default function DocsModule() {
  const [ready, setReady] = useState(mock === null);
  useEffect(() => void mock?.then(() => setReady(true)), []);
  return ready ? <Docs /> : <p className="docs-app__loading" role="status">Loading…</p>;
}

function Docs() {
  const { path } = useRouter();
  const session = useSession();
  const person = session.me.id;
  useEffect(() => bindDocsPerson(person), [person]);
  useDocsEvents();
  const ref = useHere(path);
  const pg = ref.kind === "docs.page" ? ref.params?.pg ?? "" : "";
  const pageId = /^[0-9a-f-]{36}$/i.test(pg) ? pg.toLowerCase() : null;
  // The page the address names opens here when no move opened it already (the window's first address).
  useEffect(() => openPage(pageId, loadedAt()), [pageId]);
  // A /docs/d/{id} short link becomes the page's own address.
  useEffect(() => {
    if (path.startsWith('/docs/d/') && ref.kind === "docs.page") go(docsPathOf(ref), true);
  }, [path, ref]);
  const tab = useMemo(() => ({ id: "docs", page: ref }), [ref]);
  const shellSession: Session = useMemo(() => ({ activeSpace: "docs", tab }), [tab]);
  // The phone's column is open for the address it was opened on; moving on closes it.
  const [sideFor, setSideFor] = useState<string | null>(null);
  const sideOpen = sideFor === path;
  const sideToggle = useRef<HTMLButtonElement>(null);
  const side = useRef<HTMLElement>(null);
  // Opening the phone's column moves focus into it; Escape there closes it and gives focus back to the toggle.
  useEffect(() => {
    if (sideOpen) side.current?.querySelector<HTMLElement>("a[href], button:not([disabled]), [tabindex='0']")?.focus();
  }, [sideOpen]);
  const onSideKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "Escape" || !sideOpen || e.defaultPrevented) return;
    e.preventDefault();
    setSideFor(null);
    sideToggle.current?.focus();
  };
  const setParams = useCallback(
    (p: Record<string, string>) => {
      const next = { ...ref, params: { ...ref.params, ...p } };
      history.replaceState(null, "", docsPathOf(next));
      dispatchEvent(new PopStateEvent("popstate"));
    },
    [ref],
  );
  const setTitle = useDocsTitle();
  const open = useCallback((page: PageRef) => go(docsPathOf(page)), []);
  const View = VIEWS[ref.kind];
  return (
    <>
      {BANDED.has(ref.kind) ? <PageHeader title="Docs" /> : null}
      <div className="docs-app" data-side={sideOpen ? "open" : "closed"}>
        <ToastBridge />
        <nav className="docs-app__side" id="docs-side" aria-label="Docs" ref={side} onKeyDown={onSideKey}>
          <DocsSidebarBody session={shellSession} actions={actions} />
        </nav>
        {/* The view behind the phone's open column: a tap on it closes the column (Escape does too). */}
        {sideOpen && <div className="docs-app__scrim" aria-hidden="true" onClick={() => setSideFor(null)} />}
        <div className="docs-app__main">
          <div className="docs-app__bar">
            <button type="button" ref={sideToggle} className="docs-app__sidetoggle btn ghost icon" aria-expanded={sideOpen} aria-controls="docs-side" onClick={() => setSideFor(sideOpen ? null : path)}>
              <PanelLeft size={16} aria-hidden />
              <span>Spaces and pages</span>
            </button>
            <Trail />
          </div>
          <Suspense fallback={ref.kind === "docs.page" ? <PageLoading /> : <p className="docs-app__loading" role="status">Loading…</p>}>
            {View ? (
              <View key={ref.kind === "docs.page" ? ref.params?.pg : ref.kind} tab={tab} setParams={setParams} setTitle={setTitle} open={open} visible />
            ) : (
              <section className="dx-empty dx-problem">
                <h1 className="dx-empty-title">Page not found</h1>
                <p className="dx-empty-body">This Docs address does not match a space or page.</p>
                <div className="dx-empty-action">
                  <a className="btn" href="/docs" onClick={(e) => (e.preventDefault(), go("/docs"))}>
                    Back to Docs
                  </a>
                </div>
              </section>
            )}
          </Suspense>
        </div>
      </div>
    </>
  );
}
