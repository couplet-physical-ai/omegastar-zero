import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { isEnabled } from "../../shell/nav";
import { Link, useRouter } from "../../shell/router";
import { startEarly, takeEarly } from "../../shell/early";
import { useGate } from "../../shell/gate";
import { useSession } from "../../shell/session";
import { useLoad } from "../../shell/useLoad";
import { Button, EmptyState, ModuleNotReady, NoAccess, type NotReadyState, PageHeader, Skeleton, Tabs, useRetryWhile, useToast } from "../../ui";
import { useTurnModuleOn } from "../../ui/moduleSwitch";
import { AdminPage } from "./admin";
import { errorText, isNotInstalled, signApi } from "./api";
import { DocumentDetail } from "./detail";
import { DocumentEditor, TemplateEditor } from "./editor";
import { DocumentList, firstDocuments } from "./list";
import { NdaEditPage, NdaList } from "./nda/pages";
import { SendNdaDialog } from "./nda/send";
import type { NdaKind } from "./nda/types";
import { SignContext, type SignContextValue } from "./parts";
import { type SignRoute, parseRoute, paths, sectionOf } from "./routes";
import { TemplateDetail, TemplateList } from "./templates";
import type { Info, SignEvent } from "./types";
import { UploadDialog } from "./upload";
import { WaitingList } from "./waiting";
import "./sign.css";

/** The id of the server module that serves Sign. */
export const SIGN_MODULE = "sign";
/** Live events arriving close together reload once. */
const EVENT_SETTLE_MS = 300;

function Frame({ children, header = true, actions, busy }: { children: ReactNode; header?: boolean; actions?: ReactNode; busy?: boolean }) {
  return (
    <section className="page sign-page" aria-busy={busy || undefined}>
      {header ? <PageHeader title="Sign" actions={actions} /> : null}
      {children}
    </section>
  );
}

/** What Sign does, in the line under its title while it cannot open. */
const ABOUT = "PDFs out for electronic signature, kept with their signed copy.";
/** How often a Sign that is installing or not answering is asked again; tests shorten it. */
export const readyTiming = { retryMs: 5000 };

/** The state an `Info` puts Sign in when it cannot be used yet, or null when it is ready. */
function notReadyState(info: Info): NotReadyState | null {
  if (info.status === "installing") return "installing";
  if (!info.enabled || info.status === "stopped") return "off";
  if (info.status === "failed") return "down";
  return null;
}

function Workspace({ info, route, reload }: { info: Info; route: SignRoute; reload: () => void }) {
  const { navigate } = useRouter();
  const [version, setVersion] = useState(0);
  const [touched, setTouched] = useState<string[]>([]);
  const [creating, setCreating] = useState<"document" | "template" | null>(null);
  const [sendingNda, setSendingNda] = useState<NdaKind | null>(null);
  const [focusCompany, setFocusCompany] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const changed = useCallback(() => {
    setVersion((n) => n + 1);
    reload();
  }, [reload]);

  useEffect(() => {
    const stop = signApi.events((data) => {
      const event = (typeof data === "object" && data ? data : {}) as SignEvent;
      if (event.document_id) setTouched((old) => [...old.filter((id) => id !== event.document_id), event.document_id as string].slice(-20));
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(changed, EVENT_SETTLE_MS);
    });
    return () => {
      stop();
      if (timer.current) clearTimeout(timer.current);
    };
  }, [changed]);

  const value = useMemo<SignContextValue>(() => ({ info, version, touched, changed }), [info, version, touched, changed]);
  const waitingLoad = useLoad(() => takeEarly("sign/waiting", () => signApi.waiting()), `${version}`);
  const waiting = { items: waitingLoad.data?.items ?? null, error: waitingLoad.error, reload: waitingLoad.reload };
  const waitingCount = waiting.items?.length ?? 0;
  const section = sectionOf(route);
  const write = info.can.write;
  const newDoc = write ? () => setCreating("document") : null;
  const newTemplate = write ? () => setCreating("template") : null;

  let body: ReactNode;
  let header = true;
  switch (route.view) {
    case "documents":
      body = <DocumentList onNew={newDoc} />;
      break;
    case "waiting":
      body = <WaitingList waiting={waiting} />;
      break;
    case "templates":
      body = <TemplateList onNew={newTemplate} />;
      break;
    case "ndas":
      body = <NdaList key={`${version}-${focusCompany}`} admin={info.can.admin} write={write} focusCompany={focusCompany > 0} onSend={(kind) => setSendingNda(kind)} />;
      break;
    case "nda":
      header = false;
      body = <NdaEditPage key={route.kind} kind={route.kind} admin={info.can.admin} />;
      break;
    case "admin":
      body = info.can.admin ? <AdminPage onChanged={changed} /> : <EmptyState icon="lock" title="Sign admin is for admins" body="Ask an admin if something about Sign needs changing." />;
      break;
    case "document":
      header = false;
      body = <DocumentDetail key={route.id} id={route.id} />;
      break;
    case "document-edit":
      header = false;
      body = <DocumentEditor key={route.id} id={route.id} />;
      break;
    case "template":
      header = false;
      body = <TemplateDetail key={route.id} id={route.id} />;
      break;
    case "template-edit":
      header = false;
      body = <TemplateEditor key={route.id} id={route.id} />;
      break;
    default:
      body = <EmptyState icon="doc" title="Nothing here" body="This Sign address does not lead to a page. Open Documents to find your agreements." action={<Link to={paths.documents()}>Go to documents</Link>} />;
  }

  const tabs = [
    { id: "documents", label: "Documents" },
    // Members always see what waits for them; admins see it once something does.
    ...(!info.can.admin || waitingCount > 0 || section === "waiting"
      ? [
          {
            id: "waiting",
            text: "Waiting for you",
            label: (
              <>
                Waiting for you
                {waitingCount > 0 ? (
                  <span className="sign-tab-count">
                    <span className="sign-sr"> (</span>
                    {waitingCount}
                    <span className="sign-sr">)</span>
                  </span>
                ) : null}
              </>
            ),
          },
        ]
      : []),
    { id: "templates", label: "Templates" },
    { id: "ndas", label: "NDAs" },
    ...(info.can.admin ? [{ id: "admin", label: "Admin" }] : []),
  ];
  const create = section === "templates" ? newTemplate : section === "documents" ? newDoc : null;

  return (
    <SignContext.Provider value={value}>
      <Frame
        header={header}
        actions={
          create || (write && section === "ndas") ? (
            <>
              {write && (section === "documents" || section === "ndas") ? (
                <Button icon="mail" onClick={() => setSendingNda("nda")}>
                  Send NDA
                </Button>
              ) : null}
              {create ? (
                <Button variant="primary" icon="plus" onClick={create}>
                  {section === "templates" ? "New template" : "New document"}
                </Button>
              ) : null}
            </>
          ) : null
        }
      >
        {header ? (
          <>
            {!info.you.ready ? <p className="sign-notice">Your signing account is still being set up. You can look around; sending works once it is ready.</p> : null}
            <Tabs
              label="Sign sections"
              value={section}
              onChange={(next) =>
                navigate(
                  next === "templates"
                    ? paths.templates()
                    : next === "admin"
                      ? paths.admin()
                      : next === "ndas"
                        ? paths.ndas()
                        : next === "waiting"
                          ? paths.waiting()
                          : paths.documents(),
                )
              }
              tabs={tabs}
            />
            <div className="sign-body" role="tabpanel" aria-label={section === "waiting" ? "Waiting for you" : (tabs.find((tab) => tab.id === section)?.label as string | undefined)}>
              {body}
            </div>
          </>
        ) : (
          body
        )}
      </Frame>
      {sendingNda ? (
        <SendNdaDialog
          kind={sendingNda}
          admin={info.can.admin}
          onOpenSettings={() => {
            setSendingNda(null);
            setFocusCompany((n) => n + 1);
            navigate(paths.ndas());
          }}
          onClose={() => setSendingNda(null)}
          onSent={(id) => {
            setSendingNda(null);
            changed();
            navigate(paths.document(id));
          }}
        />
      ) : null}
      {creating ? (
        <UploadDialog
          kind={creating}
          onClose={() => setCreating(null)}
          onCreated={(id) => {
            const kind = creating;
            setCreating(null);
            changed();
            navigate(kind === "document" ? paths.documentEdit(id) : paths.templateEdit(id));
          }}
        />
      ) : null}
    </SignContext.Provider>
  );
}

/** Sign: documents out for electronic signature, templates and their public links, and the admin page. */
export default function SignPage() {
  const { modules, isAdmin, me } = useSession();
  const { path, navigate } = useRouter();
  const route = parseRoute(path);
  const admin = isAdmin || me.permissions.includes("sign:admin");
  const known = modules !== null;
  const present = known ? modules.some((module) => module.id === SIGN_MODULE) : true;
  const enabled = known ? isEnabled(modules, SIGN_MODULE) : true;
  // Info is asked on every visit. When it last said Sign is ready, the page paints its frame with skeletons
  // at once; counts and states wait for this visit's info.
  // The waiting list and the documents are asked for beside info, not after it.
  const loaded = useGate(
    SIGN_MODULE,
    () => {
      if (!present || !enabled) return Promise.resolve(null);
      startEarly("sign/waiting", () => signApi.waiting());
      if (route.view === "documents") startEarly("sign/documents", firstDocuments);
      return signApi.info();
    },
    `${present}/${enabled}`,
    (answer) => answer !== null && notReadyState(answer) === null,
  );
  const info = loaded.data ?? null;
  const error = loaded.error;

  const adminRoute = route.view === "admin" && admin;
  const notReady = info ? notReadyState(info) : null;
  const waiting = notReady === "installing" || notReady === "down";
  useRetryWhile(waiting && !adminRoute, loaded.reload, readyTiming.retryMs);
  const turnModuleOn = useTurnModuleOn(SIGN_MODULE, "Sign");
  const [acting, setActing] = useState(false);
  const toast = useToast();
  const act = async (work: () => Promise<unknown>, failed: string) => {
    setActing(true);
    try {
      await work();
      loaded.reload();
    } catch (failure) {
      toast({ message: failed, hint: errorText(failure), tone: "error" });
    } finally {
      setActing(false);
    }
  };
  const toAdmin = () => navigate(paths.admin());

  if (known && !present) {
    return <ModuleNotReady title="Sign" about={ABOUT} icon="pencil" className="sign-page" state="not_installed" admin={isAdmin} note={isAdmin ? "This server's version has no Sign module. Update the server to add it." : undefined} />;
  }
  if (known && !enabled) {
    return <ModuleNotReady title="Sign" about={ABOUT} icon="pencil" className="sign-page" state="off" admin={isAdmin} action={turnModuleOn} note="Documents and templates are kept while it is off." />;
  }
  if (isNotInstalled(error) && !info) {
    if (adminRoute) {
      return (
        <Frame>
          <AdminPage onChanged={loaded.reload} />
        </Frame>
      );
    }
    return (
      <ModuleNotReady
        title="Sign"
        about={ABOUT}
        icon="pencil"
        className="sign-page"
        state="not_installed"
        admin={admin}
        action={{ label: "Install Sign", busy: acting, onClick: () => void act(signApi.adminInstall, "Sign did not install") }}
        details={{ label: "Open Sign admin", onClick: toAdmin }}
      />
    );
  }
  if (error && !info) {
    if (error.status === 403) return <NoAccess title="Sign" about={ABOUT} permission="Sign access" className="sign-page" />;
    return (
      <Frame>
        <div className="sign-card sign-error" role="alert">
          <span>Sign could not be loaded. {errorText(error)}</span>
          <Button size="sm" onClick={loaded.reload}>
            Try again
          </Button>
        </div>
      </Frame>
    );
  }
  if (!info) {
    return (
      <Frame busy>
        <div className="sign-card sign-skeleton" aria-label="Loading Sign">
          {loaded.kept ? <Skeleton height={32} width="min(360px, 60%)" /> : null}
          <Skeleton height={28} />
          <Skeleton height={28} />
          <Skeleton height={28} />
        </div>
      </Frame>
    );
  }
  if (notReady && !adminRoute) {
    const action =
      notReady === "off"
        ? { label: "Turn Sign on", busy: acting, onClick: () => void act(signApi.adminEnable, "Sign did not turn on") }
        : notReady === "down"
          ? { label: "Try again", onClick: loaded.reload }
          : undefined;
    return (
      <ModuleNotReady
        title="Sign"
        about={ABOUT}
        icon="pencil"
        className="sign-page"
        state={notReady}
        admin={admin}
        action={action}
        details={notReady === "off" ? undefined : { label: notReady === "down" ? "See what happened" : "See the progress", onClick: toAdmin }}
        note={notReady === "off" ? "Documents and templates are kept while it is off." : notReady === "down" && admin ? "The signing service stopped with an error." : undefined}
      />
    );
  }
  if (notReady) {
    return (
      <Frame>
        <AdminPage onChanged={loaded.reload} />
      </Frame>
    );
  }
  return <Workspace info={info} route={route} reload={loaded.reload} />;
}
