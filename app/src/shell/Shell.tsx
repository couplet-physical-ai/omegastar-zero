import { lazy, type ReactNode, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { PullToRefresh } from "../mobile/pull";
import { desktopUpdates, selfUpdates } from "../settings/updates";
import { type ModuleEntry, moduleForPath, modules as registry } from "../modules/registry";
import { ActiveCall } from "../modules/meet/call";
import { NotificationBell } from "../notifications/Bell";
import { isPlatformPath, PlatformRoutes, type PlatformSpace, samePage, usePlatformNav } from "../platform";
import { api } from "../api/client";
import { Avatar, Button, cx, EmptyState, Icon, IconButton, type IconName, Kbd, Menu, type MenuEntry, ModuleNotReady, NoAccess, PageHeader, SearchField, Spinner } from "../ui";
import { useTurnModuleOn } from "../ui/moduleSwitch";
import { aliasPath } from "./alias";
import type { Command } from "./commands";
import { Logo } from "./Logo";
import { isEnabled, landingPath, moduleIcon, navEntries, type NavGroup, navGroups, type NavItem, type SidebarLayout, spaceIcon, splitNav, visibleTo } from "./nav";
import { Palette } from "./Palette";
import { Link, useRouter } from "./router";
import { holds } from "../ui/form/create";
import { useSession } from "./session";
import { moreOpen, phoneTabs, reloadSidebar, rememberMoreOpen, useGroupOpen, useSidebarLayout } from "./sidebar";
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

/** A registry page whose server module is turned off, or not on this server: the shared not-ready page. */
function DisabledModule({ entry }: { entry: ModuleEntry }) {
  const { isAdmin, modules } = useSession();
  const { navigate } = useRouter();
  const turnOn = useTurnModuleOn(entry.server ?? entry.id, entry.name);
  const listed = modules?.some((module) => module.id === (entry.server ?? entry.id)) ?? false;
  return (
    <ModuleNotReady
      title={entry.name}
      icon={moduleIcon(entry.id)}
      state={listed ? "off" : "not_installed"}
      admin={isAdmin}
      action={listed ? turnOn : undefined}
      details={{ label: "Open module settings", onClick: () => navigate("/settings/modules") }}
    />
  );
}

function Redirect({ to }: { to: string }) {
  const { navigate } = useRouter();
  useEffect(() => navigate(`${to}${window.location.search}${window.location.hash}`, { replace: true }), [to, navigate]);
  return <Loading />;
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
  if (off && modules && visibleTo(off, isAdmin ? "admin" : "member")) {
    // On, but not for this person: the page's own guard says who to ask for access.
    if (isEnabled(modules, off.server ?? off.id)) return <ModulePage entry={off} />;
    return <DisabledModule entry={off} />;
  }
  // An admin-only page (Builder) opened by a member: who to ask, as a module page does for its own access.
  if (off && !isAdmin && !visibleTo(off, "member")) return <NoAccess title={off.name} permission="the admin role" />;
  if (path === "/") return <Loading />;
  const alias = aliasPath(path, registry);
  if (alias) return <Redirect to={alias} />;
  return <NotFound />;
}

function UserMenu({ onTheme }: { onTheme: () => void }) {
  const { me, signOut } = useSession();
  // Members may have no name on file; the email still says whose account this is.
  const who = me.name?.trim() || me.email;
  const { navigate } = useRouter();
  const items: MenuEntry[] = [
    { kind: "label", label: me.name || me.email, detail: me.name ? me.email : undefined },
    { label: "Your profile", icon: "user", onSelect: () => navigate(`/people/${me.id}`) },
    { label: "Settings", icon: "settings", onSelect: () => navigate("/settings") },
    { label: "Connect an agent", icon: "terminal", onSelect: () => navigate("/settings/agent") },
    { label: "Switch theme", icon: effectiveTheme(storedTheme()) === "dark" ? "sun" : "moon", onSelect: onTheme },
    { kind: "separator" },
    { label: "Sign out", icon: "logout", onSelect: () => void signOut() },
  ];
  return (
    <Menu
      items={items}
      renderTrigger={(props) => (
        <button type="button" className="topbar__user" {...props}>
          <span className="ui-visually-hidden">Account: {who}</span>
          <span aria-hidden="true">
            <Avatar name={who} src={me.photo_url} size={24} />
          </span>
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

const isSettings = (path: string) => path === "/settings" || path.startsWith("/settings/");

const isModule = (item: NavItem): item is ModuleEntry => !("space" in item);

/** The page of space `space` that `path` is on: its entry's label, or the space's title on its home; else undefined. */
function spaceHere(path: string, space: PlatformSpace): string | undefined {
  const item = space.items.find((entry) => samePage(entry.path, path));
  if (item) return item.label;
  return space.path !== null && samePage(space.path, path) ? space.title : undefined;
}

/**
 * For the More row: the name of the page `path` is on, when that page lives under More.
 * Under More means a module or group in `items`, a page of a space in `lists`, or Settings.
 * Undefined when the page lives elsewhere.
 */
function moreLabel(path: string, items: readonly NavItem[], current: ModuleEntry | undefined, lists: readonly PlatformSpace[]): string | undefined {
  if (current && items.includes(current)) return current.name;
  if (isSettings(path)) return "Settings";
  for (const space of [...items.flatMap((item) => ("space" in item ? [item.space] : [])), ...lists]) {
    const here = spaceHere(path, space);
    if (here !== undefined) return here;
  }
  return undefined;
}

/** Class names of the sidebar's or the phone's More list, and the prefix of their element ids. */
interface View {
  link: string;
  group: string;
  title: string;
  fold: string;
  ids: string;
}

const SIDEBAR: View = { link: "sidebar__link", group: "sidebar__more-group", title: "sidebar__more-title", fold: "sidebar__fold", ids: "sidebar" };
const SHEET: View = { link: "tabbar-sheet__link", group: "tabbar-sheet__group", title: "tabbar-sheet__title", fold: "tabbar-sheet__fold", ids: "tabbar" };

interface FoldProps {
  view: View;
  id: string;
  icon: IconName;
  label: string;
  open: boolean;
  /** The page inside it that is open while it is closed, so it can still be found; undefined when there is none. */
  here: string | undefined;
  onToggle: () => void;
  className?: string;
  children: ReactNode;
}

/** A row that opens and closes the list below it in place, as More and the groups do. */
function Fold({ view, id, icon, label, open, here, onToggle, className, children }: FoldProps) {
  return (
    <div className={cx(view.fold, className)}>
      <button type="button" className={cx(view.link, here !== undefined && "is-current")} aria-expanded={open} aria-controls={id} onClick={onToggle}>
        <Icon name={icon} />
        <span>{label}</span>
        {here ? (
          <span className={`${view.fold}-here`}>
            <span className="ui-visually-hidden">, now on </span>
            {here}
          </span>
        ) : null}
        <span className={`${view.fold}-chevron`}>
          <Icon name="chevronRight" size={14} />
        </span>
      </button>
      <div id={id} className={`${view.fold}-list`} role="group" aria-label={label} hidden={!open}>
        {children}
      </div>
    </div>
  );
}

/**
 * A space as its own group, in the sidebar and in the phone's More list alike.
 * It stays closed until this person opens it on this device.
 * One stored state per person and group remembers it.
 */
function GroupFold({ group, view, onPick }: { group: NavGroup; view: View; onPick?: () => void }) {
  const { path } = useRouter();
  const { me } = useSession();
  const [open, setOpen] = useGroupOpen(me.id, group.id);
  const here = open ? undefined : spaceHere(path, group.space);
  // On the group's own home page the row is current, but naming the group twice would add nothing.
  return (
    <Fold
      view={view}
      id={`${view.ids}-group-${group.id}`}
      icon={spaceIcon(group.space.icon)}
      label={group.name}
      open={open}
      here={here === group.name ? "" : here}
      onToggle={() => setOpen(!open)}
    >
      {group.space.items.map((item) => (
        <MoreLink key={item.id} to={item.path} icon={spaceIcon(item.icon)} label={item.label} current={samePage(item.path, path)} className={view.link} onPick={onPick} />
      ))}
    </Fold>
  );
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

/** A module's link or a group, in the sidebar or the phone's More list. */
function NavRow({ item, current, view, onPick }: { item: NavItem; current: ModuleEntry | undefined; view: View; onPick?: () => void }) {
  if ("space" in item) return <GroupFold group={item} view={view} onPick={onPick} />;
  return <MoreLink to={item.path} icon={moduleIcon(item.id)} label={item.name} current={item === current} className={view.link} onPick={onPick} />;
}

/** Everything under More: the modules and groups that are not pinned, the other spaces' pages, then Settings. */
function MoreItems({ items, lists, current, view, onPick }: { items: NavItem[]; lists: PlatformSpace[]; current: ModuleEntry | undefined; view: View; onPick?: () => void }) {
  const { path } = useRouter();
  return (
    <>
      {items.map((item) => (
        <NavRow key={item.id} item={item} current={current} view={view} onPick={onPick} />
      ))}
      {lists.map((space) =>
        space.items.length ? (
          <div key={space.id} className={view.group} role="group" aria-labelledby={`more-space-${space.id}`}>
            <div className={view.title} id={`more-space-${space.id}`}>
              {space.title}
            </div>
            {space.items.map((item) => (
              <MoreLink key={item.id} to={item.path} icon={spaceIcon(item.icon)} label={item.label} current={samePage(item.path, path)} className={view.link} onPick={onPick} />
            ))}
          </div>
        ) : null,
      )}
      <div className={view.group}>
        <MoreLink to="/settings" icon="settings" label="Settings" current={isSettings(path)} className={view.link} onPick={onPick} />
      </div>
    </>
  );
}

/** The sidebar's More row: it opens and closes the rest of the nav in place, and remembers that per person. */
function MoreSection({ more, lists, current }: { more: NavItem[]; lists: PlatformSpace[]; current: ModuleEntry | undefined }) {
  const { path } = useRouter();
  const { me } = useSession();
  const [open, setOpen] = useState(() => moreOpen(me.id));
  const toggle = () => {
    rememberMoreOpen(me.id, !open);
    setOpen(!open);
  };
  return (
    <Fold view={SIDEBAR} id="sidebar-more" className="sidebar__more" icon="menu" label="More" open={open} here={open ? undefined : moreLabel(path, more, current, lists)} onToggle={toggle}>
      <MoreItems items={more} lists={lists} current={current} view={SIDEBAR} />
    </Fold>
  );
}

/**
 * A phone's bottom tab bar: the first pinned pages and More.
 * More opens the sidebar's full list, groups included, in place above the bar.
 * A picked page, Escape or More again closes it.
 */
function PhoneTabs({ primary, more: rest, lists, current }: { primary: NavItem[]; more: NavItem[]; lists: PlatformSpace[]; current: ModuleEntry | undefined }) {
  const { path } = useRouter();
  // The list is open on the page it was opened on; going to another page closes it.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === path;
  const setOpen = (value: boolean) => setOpenOn(value ? path : null);
  const { bar, more } = phoneTabs(primary, rest, isModule);
  const inMore = moreLabel(path, more, current, lists) !== undefined;
  const close = () => setOpen(false);
  return (
    <>
      {open ? <div className="tabbar-more__backdrop" aria-hidden="true" onClick={close} /> : null}
      <div
        id="tabbar-more"
        className="tabbar-more"
        role="dialog"
        aria-labelledby="tabbar-more-title"
        hidden={!open}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          close();
          document.getElementById("tabbar-more-button")?.focus();
        }}
      >
        <h2 id="tabbar-more-title" className="tabbar-more__title">More</h2>
        <nav key={open ? "open" : "closed"} className="tabbar-sheet" aria-label="More pages">
          <MoreItems items={more} lists={lists} current={current} view={SHEET} onPick={close} />
        </nav>
      </div>
      <nav className="tabbar" aria-label="Modules">
        {bar.filter(isModule).map((entry) => (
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
      { id: "agent", title: "Connect an agent", group: "Actions", icon: "terminal", keywords: "mcp cli claude codex cursor prompt key", run: () => navigate("/settings/agent") },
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
  const { me, modules, isAdmin } = useSession();
  const { path } = useRouter();
  const layout = useSidebarLayout();
  useEffect(() => {
    void reloadSidebar();
  }, []);
  // Every page shares #main as its scroll box: a new page starts at its top, not where the last one was scrolled.
  const scrolledFor = useRef(path);
  useLayoutEffect(() => {
    if (scrolledFor.current === path) return;
    scrolledFor.current = path;
    const main = document.getElementById("main");
    if (main) main.scrollTop = 0;
  }, [path]);
  const entries = useMemo(
    () => navEntries(registry, modules, isAdmin ? "admin" : "member", (permission) => holds(me.permissions, me.roles, permission)),
    [modules, isAdmin, me],
  );
  const [palette, setPalette] = useState<{ open: boolean; query: string }>({ open: false, query: "" });
  const [, setThemeRound] = useState(0);
  const toggleTheme = useCallback(() => {
    applyTheme(effectiveTheme(storedTheme()) === "dark" ? "light" : "dark");
    setThemeRound((n) => n + 1);
  }, []);
  const spaces = usePlatformNav();
  const { groups, lists } = useMemo(() => navGroups(spaces, entries), [spaces, entries]);
  const items = useMemo<NavItem[]>(() => [...entries, ...groups], [entries, groups]);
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
  const { primary, more } = splitNav(items, layout ?? undefined);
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
            {primary.map((item) => (
              <NavRow key={item.id} item={item} current={current} view={SIDEBAR} />
            ))}
            <MoreSection more={more} lists={lists} current={current} />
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
        <ActiveCall />
      </div>
      <PhoneTabs primary={primary} more={more} lists={lists} current={current} />
      <Palette
        open={palette.open}
        initialQuery={palette.query}
        commands={commands}
        onClose={() => setPalette({ open: false, query: "" })}
      />
    </div>
  );
}
