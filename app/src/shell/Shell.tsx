import { Suspense, useEffect, useState, type MouseEvent } from "react";

import { type ModuleEntry, moduleForPath, modules } from "../modules/registry";

function usePath(): [string, (path: string) => void] {
  const [path, setPath] = useState(() => window.location.pathname);
  useEffect(() => {
    const onPop = () => setPath(window.location.pathname);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const navigate = (next: string) => {
    window.history.pushState(null, "", next);
    setPath(next);
  };
  return [path, navigate];
}

function ModulePage({ entry }: { entry: ModuleEntry }) {
  const Page = entry.page;
  if (!Page) {
    return (
      <section className="page">
        <h1>{entry.name}</h1>
        <p className="muted">This module has no page yet.</p>
      </section>
    );
  }
  return (
    <Suspense fallback={<p className="muted">Loading</p>}>
      <Page />
    </Suspense>
  );
}

export function Shell() {
  const [path, navigate] = usePath();
  const current = moduleForPath(path);
  const follow = (event: MouseEvent<HTMLAnchorElement>, to: string) => {
    event.preventDefault();
    navigate(to);
  };
  return (
    <div className="shell">
      <nav className="nav" aria-label="Modules">
        <a className="brand" href="/" onClick={(event) => follow(event, "/")}>
          Omegastar Zero
        </a>
        {modules.map((entry) => (
          <a
            key={entry.id}
            href={entry.path}
            aria-current={entry === current ? "page" : undefined}
            onClick={(event) => follow(event, entry.path)}
          >
            {entry.name}
          </a>
        ))}
      </nav>
      <main className="main">
        {current ? (
          <ModulePage entry={current} />
        ) : (
          <section className="page">
            <h1>Omegastar Zero</h1>
            <p className="muted">Pick a module on the left.</p>
          </section>
        )}
      </main>
    </div>
  );
}
