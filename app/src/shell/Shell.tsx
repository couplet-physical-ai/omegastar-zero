import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";

import { type ModuleEntry, moduleForPath, modules as registry } from "../modules/registry";
import { Avatar, Button, EmptyState, Icon, Menu, type MenuEntry, PageHeader, SearchField, Spinner } from "../ui";
import type { Command } from "./commands";
import { Logo } from "./Logo";
import { moduleIcon, navEntries } from "./nav";
import { Palette } from "./Palette";
import { Link, useRouter } from "./router";
import { useSession } from "./session";
import { applyTheme, effectiveTheme, storedTheme } from "./theme";

const Settings = lazy(() => import("../settings/Settings"));

function ModulePage({ entry }: { entry: ModuleEntry }) {
  const Page = entry.page;
  if (!Page) {
    return (
      <section className="page">
        <PageHeader title={entry.name} />
        <EmptyState icon={moduleIcon(entry.id)} title={`${entry.name} has no page yet`} body="The module runs on the server; its screens are still to come." />
      </section>
    );
  }
  return (
    <Suspense fallback={<Loading />}>
      <Page />
    </Suspense>
  );
}

function Loading() {
  return (
    <div className="shell__loading">
      <Spinner />
    </div>
  );
}

function DisabledModule({ entry }: { entry: ModuleEntry }) {
  const { isAdmin } = useSession();
  const { navigate } = useRouter();
  return (
    <section className="page">
      <PageHeader title={entry.name} />
      <EmptyState
        icon={moduleIcon(entry.id)}
        title={`${entry.name} is turned off`}
        body={isAdmin ? "Turn it on in Settings to use it." : "Ask an admin to turn it on."}
        action={isAdmin ? <Button onClick={() => navigate("/settings/modules")}>Open module settings</Button> : null}
      />
    </section>
  );
}

function NotFound() {
  const { navigate } = useRouter();
  return (
    <section className="page">
      <EmptyState icon="grid" title="Nothing here" body="This address does not match a page." action={<Button onClick={() => navigate("/")}>Go home</Button>} />
    </section>
  );
}

function Content({ entries }: { entries: ModuleEntry[] }) {
  const { path, navigate } = useRouter();
  const { modules } = useSession();
  const first = entries[0]?.path;
  useEffect(() => {
    if (path === "/" && first) navigate(first, { replace: true });
  }, [path, first, navigate]);
  if (path === "/settings" || path.startsWith("/settings/")) {
    return (
      <Suspense fallback={<Loading />}>
        <Settings />
      </Suspense>
    );
  }
  const entry = moduleForPath(path, entries);
  if (entry) return <ModulePage entry={entry} />;
  const off = moduleForPath(path, registry);
  if (off && modules) return <DisabledModule entry={off} />;
  if (path === "/") return <Loading />;
  return <NotFound />;
}

function UserMenu({ onTheme }: { onTheme: () => void }) {
  const { me, signOut } = useSession();
  const { navigate } = useRouter();
  const items: MenuEntry[] = [
    { kind: "label", label: me.name || me.email, detail: me.name ? me.email : undefined },
    { label: "Your profile", icon: "user", onSelect: () => navigate(`/people/${me.id}`) },
    { label: "Settings", icon: "settings", onSelect: () => navigate("/settings") },
    { label: "Switch theme", icon: effectiveTheme(storedTheme()) === "dark" ? "sun" : "moon", onSelect: onTheme },
    { kind: "separator" },
    { label: "Sign out", icon: "logout", onSelect: () => void signOut() },
  ];
  return (
    <Menu
      items={items}
      renderTrigger={(props) => (
        <button type="button" className="topbar__user" aria-label={`Account: ${me.name}`} {...props}>
          <Avatar name={me.name || me.email} src={me.photo_url} size={26} />
        </button>
      )}
    />
  );
}

function useCommands(entries: ModuleEntry[], toggleTheme: () => void): Command[] {
  const { navigate } = useRouter();
  const { me, isAdmin, signOut } = useSession();
  return useMemo(() => {
    const go: Command[] = entries.map((entry) => ({
      id: `go:${entry.id}`,
      title: entry.name,
      group: "Go to",
      icon: moduleIcon(entry.id),
      run: () => navigate(entry.path),
    }));
    const actions: Command[] = [
      { id: "profile", title: "Your profile", group: "Actions", icon: "user", keywords: "me account", run: () => navigate(`/people/${me.id}`) },
      { id: "keys", title: "API keys", group: "Actions", icon: "key", keywords: "token settings cli agent", run: () => navigate("/settings/keys") },
      ...(isAdmin
        ? ([
            { id: "modules", title: "Turn modules on or off", group: "Actions", icon: "grid", keywords: "settings modules enable disable", run: () => navigate("/settings/modules") },
            { id: "server", title: "Server settings", group: "Actions", icon: "server", keywords: "domain sso google", run: () => navigate("/settings/server") },
          ] satisfies Command[])
        : []),
      { id: "theme", title: "Switch theme", group: "Actions", icon: "moon", keywords: "dark light appearance", run: toggleTheme },
      { id: "signout", title: "Sign out", group: "Actions", icon: "logout", keywords: "log out", run: () => void signOut() },
    ];
    return [...go, ...actions];
  }, [entries, navigate, me.id, isAdmin, signOut, toggleTheme]);
}

function isPaletteKey(event: KeyboardEvent): boolean {
  return (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k";
}

export function Shell() {
  const { modules } = useSession();
  const { path } = useRouter();
  const entries = useMemo(() => navEntries(registry, modules), [modules]);
  const [palette, setPalette] = useState<{ open: boolean; query: string }>({ open: false, query: "" });
  const [, setThemeRound] = useState(0);
  const toggleTheme = useCallback(() => {
    applyTheme(effectiveTheme(storedTheme()) === "dark" ? "light" : "dark");
    setThemeRound((n) => n + 1);
  }, []);
  const commands = useCommands(entries, toggleTheme);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isPaletteKey(event)) return;
      event.preventDefault();
      setPalette((value) => ({ open: !value.open, query: "" }));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const current = moduleForPath(path, entries);
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  return (
    <div className="shell">
      <aside className="sidebar">
        <Link to="/" className="sidebar__brand">
          <Logo />
          <span>Omegastar Zero</span>
        </Link>
        <nav className="sidebar__nav" aria-label="Modules">
          {entries.map((entry) => (
            <Link key={entry.id} to={entry.path} className="sidebar__link" aria-current={entry === current ? "page" : undefined}>
              <Icon name={moduleIcon(entry.id)} />
              <span>{entry.name}</span>
            </Link>
          ))}
        </nav>
        <div className="sidebar__foot">
          <Link to="/settings" className="sidebar__link" aria-current={path.startsWith("/settings") ? "page" : undefined}>
            <Icon name="settings" />
            <span>Settings</span>
          </Link>
        </div>
      </aside>
      <div className="shell__main">
        <header className="topbar">
          <SearchField
            className="topbar__search"
            value=""
            placeholder="Search or jump to…"
            shortcut={mac ? "⌘K" : "Ctrl K"}
            onChange={(query) => setPalette({ open: true, query })}
            onFocus={(event) => {
              event.currentTarget.blur();
              setPalette({ open: true, query: "" });
            }}
          />
          <div className="topbar__spacer" />
          <UserMenu onTheme={toggleTheme} />
        </header>
        <main className="content" id="main">
          <Content entries={entries} />
        </main>
      </div>
      <Palette
        open={palette.open}
        initialQuery={palette.query}
        commands={commands}
        onClose={() => setPalette({ open: false, query: "" })}
      />
    </div>
  );
}
