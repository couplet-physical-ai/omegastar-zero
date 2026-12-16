import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";

import { PullToRefresh } from "../mobile/pull";
import { type ModuleEntry, moduleForPath, modules as registry } from "../modules/registry";
import { NotificationBell } from "../notifications/Bell";
import { isPlatformPath, PlatformRoutes, type PlatformSpace, usePlatformNav } from "../platform";
import { api } from "../api/client";
import { Avatar, Button, cx, EmptyState, Icon, IconButton, type IconName, iconNames, Kbd, Menu, type MenuEntry, PageHeader, SearchField, Sheet, Spinner } from "../ui";
import type { Command } from "./commands";
import { Logo } from "./Logo";
import { landingPath, moduleIcon, navEntries, splitNav, visibleTo } from "./nav";
import { Palette } from "./Palette";
import { Link, useRouter } from "./router";
import { useSession } from "./session";
import { applyTheme, effectiveTheme, storedTheme } from "./theme";
import { useMedia } from "./useMedia";
import "./shell-nav.css";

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

/** How long `/` waits for the server's module list before it picks a page without it. */
const LANDING_WAIT_MS = 2500;

function Content({ entries }: { entries: ModuleEntry[] }) {
  const { path, navigate } = useRouter();
  const { modules, isAdmin } = useSession();
  const landing = landingPath(entries, modules);
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    if (modules) return undefined;
    const timer = window.setTimeout(() => setWaited(true), LANDING_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [modules]);
  useEffect(() => {
    if (path === "/" && landing && (modules || waited)) navigate(landing, { replace: true });
  }, [path, landing, modules, waited, navigate]);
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
        <button type="button" className="topbar__user" {...props}>
          <span className="ui-visually-hidden">Account: </span>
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

const spaceIcon = (icon: string | undefined): IconName =>
  iconNames.find((name) => name === icon) ?? "doc";

/** Whether `path` is one of the pages that live under More: a More module, a space page or Settings. */
function underMore(path: string, more: readonly ModuleEntry[], current: ModuleEntry | undefined, spaces: readonly PlatformSpace[]): boolean {
  return (
    (current !== undefined && more.includes(current)) ||
    path === "/settings" ||
    path.startsWith("/settings/") ||
    spaces.some((space) => space.path === path || space.items.some((item) => item.path === path))
  );
}

/** The name of the More page `path` is on, for the More row. */
function moreLabel(path: string, current: ModuleEntry | undefined, spaces: readonly PlatformSpace[]): string | undefined {
  if (current) return current.name;
  if (path === "/settings" || path.startsWith("/settings/")) return "Settings";
  for (const space of spaces) {
    const item = space.items.find((entry) => entry.path === path);
    if (item) return item.label;
    if (space.path === path) return space.title;
  }
  return undefined;
}

/** The sidebar's overflow menu: every module after Tasks, Chat and Docs, the spaces' pages, then Settings. */
function MoreMenu({ more, spaces, current }: { more: ModuleEntry[]; spaces: PlatformSpace[]; current: ModuleEntry | undefined }) {
  const { path, navigate } = useRouter();
  const items: MenuEntry[] = [
    ...more.map((entry): MenuEntry => ({ label: entry.name, icon: moduleIcon(entry.id), onSelect: () => navigate(entry.path) })),
    ...spaces.flatMap((space): MenuEntry[] =>
      space.items.length
        ? [
            { kind: "separator" },
            { kind: "label", label: space.title },
            ...space.items.map((item): MenuEntry => ({ label: item.label, icon: spaceIcon(item.icon), onSelect: () => navigate(item.path) })),
          ]
        : [],
    ),
    { kind: "separator" },
    { label: "Settings", icon: "settings", onSelect: () => navigate("/settings") },
  ];
  const here = underMore(path, more, current, spaces) ? moreLabel(path, current, spaces) : undefined;
  return (
    <div className="sidebar__more">
      <Menu
        items={items}
        placement="down-start"
        renderTrigger={(props) => (
          <button type="button" className={cx("sidebar__link", here !== undefined && "is-current")} {...props}>
            <Icon name="menu" />
            <span>More</span>
            {here ? (
              <span className="sidebar__more-here">
                <span className="ui-visually-hidden">, now on </span>
                {here}
              </span>
            ) : null}
          </button>
        )}
      />
    </div>
  );
}

/** A phone's bottom tab bar: Tasks, Chat and Docs, and a "More" sheet with the rest, the spaces and Settings. */
function PhoneTabs({ entries, spaces, current }: { entries: ModuleEntry[]; spaces: PlatformSpace[]; current: ModuleEntry | undefined }) {
  const { path } = useRouter();
  const [open, setOpen] = useState(false);
  const { primary: bar, more } = splitNav(entries);
  const inMore = underMore(path, more, current, spaces);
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
          <Icon name="menu" />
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
    const go: Command[] = [
      ...modules,
      ...pages,
      { id: "go:notifications", title: "Notifications", group: "Go to", icon: "bell", keywords: "inbox mentions", run: () => navigate("/notifications") },
      { id: "go:settings", title: "Settings", group: "Go to", icon: "settings", keywords: "preferences", run: () => navigate("/settings") },
    ];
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
  const { primary, more } = splitNav(entries);
  const openPalette = () => setPalette({ open: true, query: "" });
  const dark = effectiveTheme(storedTheme()) === "dark";
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="sidebar__head">
          <Link to="/" className="sidebar__brand">
            <Logo size={24} />
            <span className="sidebar__brand-text">
              <span className="sidebar__brand-name">Omegastar Zero</span>
              <span className="sidebar__brand-host">{serverHost()}</span>
              <span className="ui-visually-hidden">, home</span>
            </span>
          </Link>
          {phone ? null : <NotificationBell />}
          {phone ? null : <UserMenu onTheme={toggleTheme} />}
        </div>
        <button type="button" className="sidebar__search" onClick={openPalette} aria-keyshortcuts={mac ? "Meta+K" : "Control+K"}>
          <Icon name="search" />
          <span>
            Search<span className="ui-visually-hidden"> or jump to</span>
          </span>
          <span className="sidebar__keys" aria-hidden="true">
            <Kbd>{mac ? "⌘" : "Ctrl"}</Kbd>
            <Kbd>K</Kbd>
          </span>
        </button>
        <nav className="sidebar__nav sidebar__nav--short" aria-label="Modules">
          <div className="sidebar__group">
            {primary.map((entry) => (
              <Link key={entry.id} to={entry.path} className="sidebar__link" aria-current={entry === current ? "page" : undefined}>
                <Icon name={moduleIcon(entry.id)} />
                <span>{entry.name}</span>
              </Link>
            ))}
            <MoreMenu more={more} spaces={spaces} current={current} />
          </div>
        </nav>
        <div className="sidebar__foot sidebar__foot--end">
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
