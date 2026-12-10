import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";

import { PullToRefresh } from "../mobile/pull";
import { type ModuleEntry, moduleForPath, modules as registry } from "../modules/registry";
import { NotificationBell } from "../notifications/Bell";
import { isPlatformPath, PlatformRoutes, type PlatformSpace, usePlatformNav } from "../platform";
import { api } from "../api/client";
import { Avatar, Button, EmptyState, Icon, IconButton, type IconName, iconNames, Kbd, Menu, type MenuEntry, PageHeader, SearchField, Sheet, Spinner } from "../ui";
import type { Command } from "./commands";
import { Logo } from "./Logo";
import { moduleIcon, navEntries, phoneTabs, visibleTo } from "./nav";
import { Palette } from "./Palette";
import { Link, useRouter } from "./router";
import { useSession } from "./session";
import { applyTheme, effectiveTheme, storedTheme } from "./theme";
import { useMedia } from "./useMedia";

const Settings = lazy(() => import("../settings/Settings"));
const NotificationsPage = lazy(() => import("../notifications/NotificationsPage"));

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
  const { modules, isAdmin } = useSession();
  const first = entries[0]?.path;
  useEffect(() => {
    if (path === "/" && first) navigate(first, { replace: true });
  }, [path, first, navigate]);
  if (isPlatformPath(path)) return <PlatformRoutes />;
  if (path === "/notifications") {
    return (
      <Suspense fallback={<Loading />}>
        <NotificationsPage />
      </Suspense>
    );
  }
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
  if (off && modules && visibleTo(off, isAdmin ? "admin" : "member")) return <DisabledModule entry={off} />;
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
          <Avatar name={me.name || me.email} src={me.photo_url} size={24} />
        </button>
      )}
    />
  );
}

/** The server this app talks to, as the workspace line under the product name. */
function serverHost(): string {
  try {
    return new URL(api.url("/"), window.location.href).host;
  } catch {
    return window.location.host;
  }
}

const COLLAPSED_KEY = "omz.sidebar.collapsed";

function collapsedSpaces(): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]");
    return new Set(Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

const spaceIcon = (icon: string | undefined): IconName =>
  iconNames.find((name) => name === icon) ?? "doc";

function SpaceNav({ space, path, collapsed, onToggle }: { space: PlatformSpace; path: string; collapsed: boolean; onToggle: () => void }) {
  return (
    <div className="sidebar__space">
      <div className="sidebar__space-head">
        <button type="button" className="sidebar__space-toggle" aria-expanded={!collapsed} aria-label={`${collapsed ? "Show" : "Hide"} ${space.title}`} onClick={onToggle}>
          <Icon name={collapsed ? "chevronRight" : "chevronDown"} size={12} />
        </button>
        {space.path ? (
          <Link to={space.path} className="sidebar__space-title">
            {space.title}
          </Link>
        ) : (
          <span className="sidebar__space-title">{space.title}</span>
        )}
      </div>
      {collapsed ? null : space.items.map((item) => (
        <Link key={item.id} to={item.path} className="sidebar__link" aria-current={item.path === path ? "page" : undefined}>
          <Icon name={spaceIcon(item.icon)} />
          <span>{item.label}</span>
        </Link>
      ))}
    </div>
  );
}

/** A phone's bottom tab bar: four modules and a "More" sheet with the rest, the spaces and Settings. */
function PhoneTabs({ entries, spaces, current }: { entries: ModuleEntry[]; spaces: PlatformSpace[]; current: ModuleEntry | undefined }) {
  const { path } = useRouter();
  const [open, setOpen] = useState(false);
  const { bar, more } = phoneTabs(entries);
  const inMore =
    (current !== undefined && more.includes(current)) ||
    path === "/settings" ||
    path.startsWith("/settings/") ||
    spaces.some((space) => space.path === path || space.items.some((item) => item.path === path));
  const close = () => setOpen(false);
  return (
    <>
      <nav className="tabbar" aria-label="Modules">
        {bar.map((entry) => (
          <Link key={entry.id} to={entry.path} className="tabbar__link" aria-current={entry === current ? "page" : undefined}>
            <Icon name={moduleIcon(entry.id)} />
            <span>{entry.name}</span>
          </Link>
        ))}
        <button type="button" className="tabbar__link" aria-current={inMore ? "page" : undefined} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
          <Icon name="more" />
          <span>More</span>
        </button>
      </nav>
      <Sheet open={open} onClose={close} title="More">
        <nav className="tabbar-sheet" aria-label="More">
          {more.map((entry) => (
            <Link key={entry.id} to={entry.path} className="tabbar-sheet__link" aria-current={entry === current ? "page" : undefined} onClick={close}>
              <Icon name={moduleIcon(entry.id)} />
              <span>{entry.name}</span>
            </Link>
          ))}
          {spaces.map((space) => (
            <div key={space.id} className="tabbar-sheet__group">
              <div className="tabbar-sheet__title">{space.title}</div>
              {space.items.map((item) => (
                <Link key={item.id} to={item.path} className="tabbar-sheet__link" aria-current={item.path === path ? "page" : undefined} onClick={close}>
                  <Icon name={spaceIcon(item.icon)} />
                  <span>{item.label}</span>
                </Link>
              ))}
            </div>
          ))}
          <div className="tabbar-sheet__group">
            <Link to="/settings" className="tabbar-sheet__link" aria-current={path.startsWith("/settings") ? "page" : undefined} onClick={close}>
              <Icon name="settings" />
              <span>Settings</span>
            </Link>
          </div>
        </nav>
      </Sheet>
    </>
  );
}

function useCommands(entries: ModuleEntry[], spaces: PlatformSpace[], toggleTheme: () => void): Command[] {
  const { navigate } = useRouter();
  const { me, isAdmin, signOut } = useSession();
  return useMemo(() => {
    const modules: Command[] = entries.map((entry) => ({
      id: `go:${entry.id}`,
      title: entry.name,
      group: "Go to",
      icon: moduleIcon(entry.id),
      run: () => navigate(entry.path),
    }));
    const pages: Command[] = spaces.flatMap((space) =>
      space.items.map((item) => ({
        id: `page:${space.id}:${item.id}`,
        title: item.label,
        group: "Go to",
        icon: spaceIcon(item.icon),
        keywords: space.title,
        run: () => navigate(item.path),
      })),
    );
    const go = [...modules, ...pages];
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
  }, [entries, spaces, navigate, me.id, isAdmin, signOut, toggleTheme]);
}

function isPaletteKey(event: KeyboardEvent): boolean {
  return (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k";
}

export function Shell() {
  const { modules, isAdmin } = useSession();
  const { path } = useRouter();
  const entries = useMemo(() => navEntries(registry, modules, isAdmin ? "admin" : "member"), [modules, isAdmin]);
  const [palette, setPalette] = useState<{ open: boolean; query: string }>({ open: false, query: "" });
  const [, setThemeRound] = useState(0);
  const toggleTheme = useCallback(() => {
    applyTheme(effectiveTheme(storedTheme()) === "dark" ? "light" : "dark");
    setThemeRound((n) => n + 1);
  }, []);
  const spaces = usePlatformNav();
  const commands = useCommands(entries, spaces, toggleTheme);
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
  const phone = useMedia("(max-width: 640px)");
  const [collapsed, setCollapsed] = useState(collapsedSpaces);
  const toggleSpace = (id: string) =>
    setCollapsed((was) => {
      const next = new Set(was);
      if (!next.delete(id)) next.add(id);
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
      return next;
    });
  const openPalette = () => setPalette({ open: true, query: "" });
  const dark = effectiveTheme(storedTheme()) === "dark";
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="sidebar__head">
          <Link to="/" className="sidebar__brand" aria-label="Omegastar Zero, home">
            <span className="sidebar__mark">
              <Logo size={14} />
            </span>
            <span className="sidebar__brand-text">
              <span className="sidebar__brand-name">Omegastar Zero</span>
              <span className="sidebar__brand-host">{serverHost()}</span>
            </span>
          </Link>
          {phone ? null : <NotificationBell />}
          {phone ? null : <UserMenu onTheme={toggleTheme} />}
        </div>
        <button type="button" className="sidebar__search" onClick={openPalette} aria-label="Search or jump to">
          <Icon name="search" />
          <span>Search</span>
          <span className="sidebar__keys">
            <Kbd>{mac ? "⌘" : "Ctrl"}</Kbd>
            <Kbd>K</Kbd>
          </span>
        </button>
        <nav className="sidebar__nav" aria-label="Modules">
          <div className="sidebar__group">
            {entries.map((entry) => (
              <Link key={entry.id} to={entry.path} className="sidebar__link" aria-current={entry === current ? "page" : undefined}>
                <Icon name={moduleIcon(entry.id)} />
                <span>{entry.name}</span>
              </Link>
            ))}
          </div>
          {spaces.map((space) => (
            <SpaceNav key={space.id} space={space} path={path} collapsed={collapsed.has(space.id)} onToggle={() => toggleSpace(space.id)} />
          ))}
        </nav>
        <div className="sidebar__foot">
          <Link to="/settings" className="sidebar__link" aria-current={path.startsWith("/settings") ? "page" : undefined}>
            <Icon name="settings" />
            <span>Settings</span>
          </Link>
          <IconButton icon={dark ? "sun" : "moon"} label={dark ? "Switch to light theme" : "Switch to dark theme"} size="sm" onClick={toggleTheme} />
        </div>
      </aside>
      <div className="shell__main">
        {phone ? (
          <header className="topbar">
            <SearchField
              className="topbar__search"
              value=""
              placeholder="Search or jump to…"
              onChange={(query) => setPalette({ open: true, query })}
              onFocus={(event) => {
                event.currentTarget.blur();
                openPalette();
              }}
            />
            <NotificationBell />
            <UserMenu onTheme={toggleTheme} />
          </header>
        ) : null}
        <main className="content" id="main" data-path={path}>
          <PullToRefresh />
          <Content entries={entries} />
        </main>
      </div>
      <PhoneTabs entries={entries} spaces={spaces} current={current} />
      <Palette
        open={palette.open}
        initialQuery={palette.query}
        commands={commands}
        onClose={() => setPalette({ open: false, query: "" })}
      />
    </div>
  );
}
