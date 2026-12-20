// Drive: each person's files, what others shared with them, shared drives, the trash and search,
// on the file engine the server runs. Readiness states come from contract/drive.md, "When Drive is not ready".
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";

import { ApiError } from "../../api/client";
import { isEnabled } from "../../shell/nav";
import { Link, useRouter } from "../../shell/router";
import { useGate } from "../../shell/gate";
import { useSession } from "../../shell/session";
import { useLoad } from "../../shell/useLoad";
import { EmptyState, ModuleNotReady, NoAccess, PageHeader, SearchField, Skeleton, Tabs, useRetryWhile, useToast } from "../../ui";
import { useTurnModuleOn } from "../../ui/moduleSwitch";
import { AdminPage, SyncPage } from "./Admin";
import { driveApi, errorText, readinessOf, startPage } from "./api";
import { Browser } from "./Browser";
import { FileView, useOpenEarly } from "./FileView";
import { ErrorLine } from "./parts";
import PublicLink from "./public";
import { type DriveRoute, parseRoute, paths, type Section, sectionOf } from "./routes";
import { Search, SharedWithMe, useQueryParam } from "./Search";
import { SharedDrives } from "./SharedDrives";
import { DriveProvider, useDrive } from "./state";
import { Trash } from "./Trash";
import { UploadPanel } from "./Uploads";
import { uploads } from "./upload";
import "./drive.css";

/** The id of the server module that serves Drive. */
export const DRIVE_MODULE = "drive";
/** How often a "starting" or "busy" Drive is asked again; tests shorten it. */
export const readyTiming = { retryMs: 5000 };

const holds = (me: { roles: string[]; permissions: string[] }, permission: string): boolean =>
  me.roles.includes("admin") || me.permissions.includes("admin") || me.permissions.includes(permission);

function Frame({ children, busy }: { children: ReactNode; busy?: boolean }) {
  return (
    <section className="page drive-page" aria-busy={busy || undefined}>
      <PageHeader title="Drive" />
      {children}
    </section>
  );
}

interface SectionLink {
  id: Exclude<Section, null | "search">;
  label: string;
  /** The shorter label of the phone's tab row. */
  short?: string;
  to: () => string;
  admin?: boolean;
}

const SECTIONS: readonly SectionLink[] = [
  { id: "mine", label: "My drive", to: paths.mine },
  { id: "shared", label: "Shared with me", short: "Shared", to: paths.shared },
  { id: "drives", label: "Shared drives", short: "Drives", to: paths.drives },
  { id: "trash", label: "Trash", to: () => paths.trash() },
  { id: "sync", label: "Apps", to: paths.sync },
  { id: "admin", label: "Admin", to: paths.admin, admin: true },
];
/**
 * The section row: the kit's tabs, which never scroll sideways (tabs that do not fit wrap here, or go behind
 * the kit's More menu where it has one). A phone shows the short names.
 */
function SectionNav({ section, admin, phone }: { section: Section; admin: boolean; phone: boolean }) {
  const { navigate } = useRouter();
  const shown = SECTIONS.filter((entry) => !entry.admin || admin);
  return (
    <nav className="drive-nav" aria-label="Drive">
      <Tabs
        label="Drive sections"
        value={section ?? ""}
        onChange={(id) => {
          const entry = shown.find((candidate) => candidate.id === id);
          if (entry) navigate(entry.to());
        }}
        tabs={shown.map((entry) => ({ id: entry.id, label: phone && entry.short ? entry.short : entry.label, text: entry.label }))}
      />
    </nav>
  );
}

function SearchBox() {
  const { navigate, path } = useRouter();
  const current = useQueryParam("q");
  const onSearch = path === "/drive/search";
  const [text, setText] = useState(onSearch ? current : "");
  const [seen, setSeen] = useState(current);
  if (onSearch && current !== seen) {
    setSeen(current);
    setText(current);
  }
  return (
    <form
      role="search"
      className="drive-search"
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim()) navigate(paths.search(text.trim()));
      }}
    >
      <SearchField value={text} onChange={setText} label="Search in Drive" placeholder="Search in Drive" />
    </form>
  );
}

function Workspace({ route }: { route: DriveRoute }) {
  const { personal, drives, handovers, can, changed, phone } = useDrive();
  let found = sectionOf(route, personal?.id ?? null);
  if (route.view === "folder" && !found) {
    // A shared drive's folders sit under Shared drives; a hand-over folder shows in My drive; anything else was shared.
    if (drives.some((drive) => drive.id === route.driveId && drive.kind === "shared")) found = "drives";
    else found = handovers.some((handover) => handover.drive_id === route.driveId) ? "mine" : "shared";
  }
  // A file's page keeps the section the person came from lit.
  const [last, setLast] = useState<Section>("mine");
  if (found && found !== last && found !== "search") setLast(found);
  const section = found ?? (route.view === "item" ? last : null);

  useEffect(() => uploads.onFinished(() => changed()), [changed]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!uploads.busy()) return;
      event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);

  let body: ReactNode;
  switch (route.view) {
    case "folder":
      body = <Browser key={`${route.driveId}/${route.folderId ?? ""}`} driveId={route.driveId} folderId={route.folderId} />;
      break;
    case "item":
      body = <FileView key={route.id} id={route.id} />;
      break;
    case "shared":
      body = <SharedWithMe />;
      break;
    case "drives":
      body = <SharedDrives />;
      break;
    case "trash":
      body = <Trash key={route.driveId} driveId={route.driveId} />;
      break;
    case "search":
      body = <Search />;
      break;
    case "sync":
      body = <SyncPage />;
      break;
    case "admin":
      body = can.admin ? <AdminPage onChanged={changed} /> : <EmptyState icon="lock" title="Drive admin is for admins" body="Ask an admin if something about Drive needs changing." />;
      break;
    default:
      body = <EmptyState icon="folder" title="Nothing here" body="This Drive address does not lead to a page. Open My drive to find your files." action={<Link to={paths.mine()}>Go to My drive</Link>} />;
  }

  return (
    <Frame>
      <div className="drive-top">
        <SectionNav section={section} admin={can.admin} phone={phone} />
        <SearchBox />
      </div>
      {body}
      <UploadPanel />
    </Frame>
  );
}

/** Whether a failed listing says Drive cannot open: not ready in some way, or no access. */
const closesDrive = (error: unknown): boolean => readinessOf(error) !== null || (error instanceof ApiError && error.status === 403);

/**
 * Drive's readiness probe.
 * A folder page not on screen yet asks for its listing, the drives and the hand-overs beside the quota.
 * Then the listing decides. Drive shows once it lists; a not-ready or no-access page shows only when the listing says so.
 * Any other listing failure is the folder's own, so the quota decides.
 * A page already on screen asks for its listing itself, so only the quota is asked again.
 */
function readyProbe(route: DriveRoute, showing: boolean): Promise<unknown> {
  const quota = driveApi.quota();
  const listing = !showing && route.view === "folder" ? startPage(route) : null;
  if (!listing) return quota;
  quota.catch(() => undefined);
  return listing.then(
    () => null,
    (error: unknown) => (closesDrive(error) ? Promise.reject(error) : quota),
  );
}

/** What Drive does, in the line under its title while it cannot open. */
const ABOUT = "Your files on this server, shared and kept with their versions.";

/** Drive's page in the shell. */
export default function DrivePage() {
  const { modules, me, isAdmin } = useSession();
  const { path, navigate } = useRouter();
  const toast = useToast();
  const route = parseRoute(path);
  const permissions = useMemo(
    () => ({ write: holds(me, "drive:write"), sharePublic: holds(me, "drive:share_public"), admin: holds(me, "drive:admin") }),
    [me],
  );
  const known = modules !== null;
  const present = known ? modules.some((module) => module.id === DRIVE_MODULE) : true;
  const enabled = known ? isEnabled(modules, DRIVE_MODULE) : true;
  // The probe runs on every visit and its answer is never shown: it only says whether Drive opens.
  // When it last said so, the workspace mounts at once and asks for its own listing.
  const probe = useGate(
    DRIVE_MODULE,
    (showing) => (present && enabled && route.view !== "public" ? readyProbe(route, showing).then(() => true) : Promise.resolve(false)),
    `${present}/${enabled}`,
    (opens) => opens,
  );
  // A probe that did not reach the server keeps the marker: the workspace says itself whether its listing loads.
  const lost = probe.kept && probe.error?.status === 0;
  // A file's direct link starts its item, editor code, bytes and room with the probe.
  useOpenEarly(present && enabled && route.view === "item" ? route.id : null);
  const readiness = readinessOf(probe.error);
  const waiting = readiness === "not_ready" || readiness === "busy" || readiness === "unavailable";
  const reload = probe.reload;
  useRetryWhile(waiting, reload, readyTiming.retryMs);
  const missing = readiness === "not_installed" && permissions.admin;
  // Why the last install stopped, for the admin who tries it again.
  const last = useLoad(() => (missing ? driveApi.adminStatus() : Promise.resolve(null)), `last/${missing}`);
  const [installing, setInstalling] = useState(false);
  const turnModuleOn = useTurnModuleOn(DRIVE_MODULE, "Drive");
  const turnOn = useCallback(async () => {
    await driveApi.adminEnable().catch(() => undefined);
    reload();
  }, [reload]);
  const install = async () => {
    setInstalling(true);
    try {
      await driveApi.adminInstall();
      reload();
    } catch (failure) {
      toast({ message: "Drive did not install", hint: errorText(failure), tone: "error" });
    } finally {
      setInstalling(false);
    }
  };

  if (route.view === "public") return <PublicLink token={route.token} />;
  if (known && (!present || !enabled)) {
    return (
      <ModuleNotReady
        title="Drive"
        about={ABOUT}
        icon="folder"
        className="drive-page"
        state={present ? "off" : "not_installed"}
        admin={isAdmin}
        action={present ? turnModuleOn : undefined}
        note={present ? "Files are kept while it is off." : isAdmin ? "This server's version has no Drive module. Update the server to add it." : undefined}
      />
    );
  }
  if (readiness === "not_installed") {
    if (permissions.admin && route.view === "admin") {
      return (
        <Frame>
          <AdminPage onChanged={reload} />
        </Frame>
      );
    }
    const failed = last.data?.phase === "failed" ? last.data : null;
    return (
      <ModuleNotReady
        title="Drive"
        about={ABOUT}
        icon="folder"
        className="drive-page"
        state="not_installed"
        admin={permissions.admin}
        action={{ label: failed ? "Try the install again" : "Install Drive", busy: installing, onClick: () => void install() }}
        details={{ label: "Choose the space for files first", onClick: () => navigate(paths.admin()) }}
        note={failed?.message ? `The last install stopped: ${failed.message}` : undefined}
      />
    );
  }
  if (readiness === "off") {
    return (
      <ModuleNotReady
        title="Drive"
        about={ABOUT}
        icon="folder"
        className="drive-page"
        state="off"
        admin={permissions.admin}
        action={{ label: "Turn Drive on", onClick: () => void turnOn() }}
        note="Files, shares and links are kept while it is off."
      />
    );
  }
  if (waiting) {
    return (
      <ModuleNotReady
        title="Drive"
        about={ABOUT}
        icon="folder"
        className="drive-page"
        state={readiness === "not_ready" ? "starting" : readiness === "busy" ? "busy" : "down"}
        admin={permissions.admin}
        action={{ label: "Try again", onClick: reload }}
      />
    );
  }
  if (probe.error && probe.data === undefined && !lost) {
    if (probe.error.status === 403) return <NoAccess title="Drive" about={ABOUT} permission="Drive access" className="drive-page" />;
    return (
      <Frame>
        <ErrorLine onRetry={reload}>Drive could not be loaded. {errorText(probe.error)}</ErrorLine>
      </Frame>
    );
  }
  if (probe.data === undefined && probe.loading && !probe.kept) {
    return (
      <Frame busy>
        <div className="drive-skeleton" aria-label="Loading Drive">
          <Skeleton height={28} width={280} />
          <Skeleton height={30} />
          <Skeleton height={30} />
          <Skeleton height={30} />
        </div>
      </Frame>
    );
  }
  return (
    <DriveProvider permissions={permissions}>
      <Workspace route={route} />
    </DriveProvider>
  );
}
