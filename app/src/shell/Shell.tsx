import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";

import { PullToRefresh } from "../mobile/pull";
import { desktopUpdates, selfUpdates } from "../settings/updates";
import { type ModuleEntry, moduleForPath, modules as registry } from "../modules/registry";
import { NotificationBell } from "../notifications/Bell";
import { isPlatformPath, PlatformRoutes, type PlatformSpace, usePlatformNav } from "../platform";
import { api } from "../api/client";
import { Avatar, Button, cx, EmptyState, Icon, IconButton, type IconName, iconNames, Kbd, Menu, type MenuEntry, PageHeader, SearchField, Spinner } from "../ui";
import type { Command } from "./commands";
import { Logo } from "./Logo";
import { landingPath, moduleIcon, navEntries, type SidebarLayout, splitNav, visibleTo } from "./nav";
import { Palette } from "./Palette";
import { Link, useRouter } from "./router";
import { useSession } from "./session";
import { moreOpen, phoneTabs, reloadSidebar, rememberMoreOpen, useSidebarLayout } from "./sidebar";
import { applyTheme, effectiveTheme, storedTheme } from "./theme";
import { UpdateNotices } from "./UpdateNotices";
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

function Content({ entries, layout }: { entries: ModuleEntry[]; layout: SidebarLayout | undefined }) {
  const { path, navigate } = useRouter();
  const { modules, isAdmin } = useSession();
  const landing = landingPath(entries, modules, layout);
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

/** A More page's link in the sidebar's More section or the phone's More list. */
function MoreLink({ to, icon, label, current, className, onPick }: { to: string; icon: IconName; label: string; current: boolean; className: string; onPick?: () => void }) {
  return (
    <Link to={to} className={className} aria-current={current ? "page" : undefined} onClick={onPick}>
      <Icon name={icon} />
      <span>{label}</span>
    </Link>
  );
}

/** Everything under More: the modules that are not pinned, the spaces' pages, then Settings. */
function MoreItems({ more, spaces, current, link, group, title, onPick }: { more: ModuleEntry[]; spaces: PlatformSpace[]; current: ModuleEntry | undefined; link: string; group: string; title: string; onPick?: () => void }) {
  const { path } = useRouter();
  return (
    <>
      {more.map((entry) => (
        <MoreLink key={entry.id} to={entry.path} icon={moduleIcon(entry.id)} label={entry.name} current={entry === current} className={link} onPick={onPick} />
      ))}
      {spaces.map((space) =>
        space.items.length ? (
          <div key={space.id} className={group} role="group" aria-labelledby={`more-space-${space.id}`}>
            <div className={title} id={`more-space-${space.id}`}>
              {space.title}
            </div>
            {space.items.map((item) => (
              <MoreLink key={item.id} to={item.path} icon={spaceIcon(item.icon)} label={item.label} current={item.path === path} className={link} onPick={onPick} />
            ))}
          </div>
        ) : null,
      )}
      <div className={group}>
        <MoreLink to="/settings" icon="settings" label="Settings" current={path === "/settings" || path.startsWith("/settings/")} className={link} onPick={onPick} />
      </div>
    </>
  );
}

/** The sidebar's More row: it opens and closes the rest of the nav in place, and remembers that per person. */
function MoreSection({ more, spaces, current }: { more: ModuleEntry[]; spaces: PlatformSpace[]; current: ModuleEntry | undefined }) {
  const { path } = useRouter();
  const { me } = useSession();
  const [open, setOpen] = useState(() => moreOpen(me.id));
  const toggle = () => {
    rememberMoreOpen(me.id, !open);
    setOpen(!open);
  };
  const here = !open && underMore(path, more, current, spaces) ? moreLabel(path, current, spaces) : undefined;
  return (
    <div className="sidebar__more">
      <button type="button" className={cx("sidebar__link", here !== undefined && "is-current")} aria-expanded={open} aria-controls="sidebar-more" onClick={toggle}>
        <Icon name="menu" />
        <span>More</span>
        {here ? (
          <span className="sidebar__more-here">
            <span className="ui-visually-hidden">, now on </span>
            {here}
          </span>
        ) : null}
        <span className="sidebar__more-chevron">
          <Icon name="chevronRight" size={14} />
        </span>
      </button>
      <div id="sidebar-more" className="sidebar__more-list" role="group" aria-label="More" hidden={!open}>
        <MoreItems more={more} spaces={spaces} current={current} link="sidebar__link" group="sidebar__more-group" title="sidebar__more-title" />
      </div>
    </div>
  );
}

/**
 * A phone's bottom tab bar: the first pinned pages and More. More opens the full list in place above the bar,
 * the same list as the sidebar's; it closes when a page is picked, with Escape, or with More again.
 */
function PhoneTabs({ primary, more: rest, spaces, current }: { primary: ModuleEntry[]; more: ModuleEntry[]; spaces: PlatformSpace[]; current: ModuleEntry | undefined }) {
  const { path } = useRouter();
  // The list is open on the page it was opened on; going to another page closes it.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === path;
  const setOpen = (value: boolean) => setOpenOn(value ? path : null);
  const { bar, more } = phoneTabs(primary, rest);
  const inMore = underMore(path, more, current, spaces);
  const close = () => setOpen(false);
  return (
    <>
      <div
        id="tabbar-more"
        className="tabbar-more"
        hidden={!open}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          close();
          document.getElementById("tabbar-more-button")?.focus();
        }}
      >
        <nav className="tabbar-sheet" aria-label="More">
          <MoreItems more={more} spaces={spaces} current={current} link="tabbar-sheet__link" group="tabbar-sheet__group" title="tabbar-sheet__title" onPick={close} />
        </nav>
      </div>
      <nav className="tabbar" aria-label="Modules">
        {bar.map((entry) => (
          <Link key={entry.id} to={entry.path} className="tabbar__link" aria-current={entry === current ? "page" : undefined}>
            <Icon name={moduleIcon(entry.id)} />
            <span>{entry.name}</span>
          </Link>
        ))}
        <button
          type="button"
          id="tabbar-more-button"
          className="tabbar__link"
          aria-current={inMore && !open ? "page" : undefined}
          aria-expanded={open}
          aria-controls="tabbar-more"
          onClick={() => setOpen(!open)}
        >
          <Icon name={open ? "chevronDown" : "menu"} />
          <span>More</span>
        </button>
      </nav>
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
      { id: "sidebar", title: "Arrange the sidebar", group: "Actions", icon: "menu", keywords: "settings pin more order nav", run: () => navigate("/settings/sidebar") },
      { id: "keys", title: "API keys", group: "Actions", icon: "key", keywords: "token settings cli agent", run: () => navigate("/settings/keys") },
      ...(isAdmin
        ? ([
            { id: "modules", title: "Turn modules on or off", group: "Actions", icon: "grid", keywords: "settings modules enable disable", run: () => navigate("/settings/modules") },
            { id: "server", title: "Server settings", group: "Actions", icon: "server", keywords: "domain sso google", run: () => navigate("/settings/server") },
            { id: "server-update", title: "Update the server", group: "Actions", icon: "server", keywords: "updates upgrade release version", run: () => navigate("/settings/server") },
          ] satisfies Command[])
        : []),
      ...(selfUpdates()
        ? ([
            { id: "app-update", title: "Update the app now", group: "Actions", icon: "download", keywords: "updates upgrade release version desktop", run: () => void desktopUpdates.updateNow() },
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
  const layout = useSidebarLayout();
  useEffect(() => {
    void reloadSidebar();
  }, []);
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
  const { primary, more } = splitNav(entries, layout ?? undefined);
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
        <nav className="sidebar__nav" aria-label="Modules">
          <div className="sidebar__group">
            {primary.map((entry) => (
              <Link key={entry.id} to={entry.path} className="sidebar__link" aria-current={entry === current ? "page" : undefined}>
                <Icon name={moduleIcon(entry.id)} />
                <span>{entry.name}</span>
              </Link>
            ))}
            <MoreSection more={more} spaces={spaces} current={current} />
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
        <UpdateNotices />
        <main className="content" id="main" data-path={path}>
          <PullToRefresh />
          <Content entries={entries} layout={layout ?? undefined} />
        </main>
      </div>
      <PhoneTabs primary={primary} more={more} spaces={spaces} current={current} />
      <Palette
        open={palette.open}
        initialQuery={palette.query}
        commands={commands}
        onClose={() => setPalette({ open: false, query: "" })}
      />
    </div>
  );
}
