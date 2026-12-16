import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { isEnabled } from "../../shell/nav";
import { Link, useRouter } from "../../shell/router";
import { useSession } from "../../shell/session";
import { useLoad } from "../../shell/useLoad";
import { Button, EmptyState, PageHeader, Skeleton, Tabs } from "../../ui";
import { AdminPage } from "./admin";
import { errorText, isNotInstalled, signApi } from "./api";
import { DocumentDetail } from "./detail";
import { DocumentEditor, TemplateEditor } from "./editor";
import { DocumentList } from "./list";
import { SignContext, type SignContextValue } from "./parts";
import { type SignRoute, parseRoute, paths, sectionOf } from "./routes";
import { TemplateDetail, TemplateList } from "./templates";
import type { Info, SignEvent } from "./types";
import { UploadDialog } from "./upload";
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

/** A calm explanation when Sign cannot be used yet, with the way forward for admins. */
function Notice({ title, body, admin, action }: { title: string; body: string; admin: boolean; action?: ReactNode }) {
  const { navigate } = useRouter();
  return (
    <Frame>
      <div className="sign-card sign-setup" role="region" aria-labelledby="sign-setup-title">
        <h2 className="sign-setup__title" id="sign-setup-title">
          {title}
        </h2>
        <p>{body}</p>
        <div className="sign-actions">
          {admin ? (
            <Button variant="primary" onClick={() => navigate(paths.admin())}>
              Open Sign admin
            </Button>
          ) : null}
          {action}
        </div>
      </div>
    </Frame>
  );
}

function notReadyText(info: Info): { title: string; body: string } | null {
  if (info.status === "installing") return { title: "Sign is being installed", body: "The signing service is still starting. Documents and templates appear here when it is ready, usually within a few minutes." };
  if (!info.enabled || info.status === "stopped") return { title: "Sign is turned off", body: "An admin turned Sign off. Documents and templates are kept and come back when it is turned on again." };
  if (info.status === "failed") return { title: "Sign is not working", body: "The signing service stopped with an error. An admin can see what happened on the Sign admin page." };
  return null;
}

function Workspace({ info, route, reload }: { info: Info; route: SignRoute; reload: () => void }) {
  const { navigate } = useRouter();
  const [version, setVersion] = useState(0);
  const [touched, setTouched] = useState<string[]>([]);
  const [creating, setCreating] = useState<"document" | "template" | null>(null);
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
    case "templates":
      body = <TemplateList onNew={newTemplate} />;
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
      body = <EmptyState icon="doc" title="Nothing here" action={<Link to={paths.documents()}>Go to documents</Link>} />;
  }

  const tabs = [
    { id: "documents", label: "Documents" },
    { id: "templates", label: "Templates" },
    ...(info.can.admin ? [{ id: "admin", label: "Admin" }] : []),
  ];
  const create = section === "templates" ? newTemplate : section === "documents" ? newDoc : null;

  return (
    <SignContext.Provider value={value}>
      <Frame
        header={header}
        actions={
          create ? (
            <Button variant="primary" icon="plus" onClick={create}>
              {section === "templates" ? "New template" : "New document"}
            </Button>
          ) : null
        }
      >
        {header ? (
          <>
            {!info.you.ready ? <p className="sign-notice">Your signing account is still being set up. You can look around; sending works once it is ready.</p> : null}
            <Tabs
              label="Sign sections"
              value={section}
              onChange={(next) => navigate(next === "templates" ? paths.templates() : next === "admin" ? paths.admin() : paths.documents())}
              tabs={tabs}
            />
            <div className="sign-body" role="tabpanel" aria-label={tabs.find((tab) => tab.id === section)?.label}>
              {body}
            </div>
          </>
        ) : (
          body
        )}
      </Frame>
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
  const { path } = useRouter();
  const route = parseRoute(path);
  const admin = isAdmin || me.permissions.includes("sign:admin");
  const known = modules !== null;
  const present = known ? modules.some((module) => module.id === SIGN_MODULE) : true;
  const enabled = known ? isEnabled(modules, SIGN_MODULE) : true;
  const loaded = useLoad(() => (present && enabled ? signApi.info() : Promise.resolve(null)), `${present}/${enabled}`);
  const info = loaded.data ?? null;
  const error = loaded.error;

  if (known && !present) {
    return <Notice title="Sign is not on this server" body="This server does not have the Sign module. Update the server to a release that has it." admin={false} />;
  }
  if (known && !enabled) {
    return <Notice title="Sign is turned off" body="An admin turned the Sign module off in module settings. Documents and templates are kept." admin={false} />;
  }
  const adminRoute = route.view === "admin" && admin;
  if (isNotInstalled(error) && !info) {
    if (adminRoute) {
      return (
        <Frame>
          <AdminPage onChanged={loaded.reload} />
        </Frame>
      );
    }
    return (
      <Notice
        title="Sign is not installed yet"
        body={
          admin
            ? "Sign puts PDFs out for electronic signature: you place the fields, send each person their link, and keep the signed copy with its certificate. Install it from the admin page; it takes a few minutes."
            : "Sign puts PDFs out for electronic signature. Ask an admin to install it; documents and templates will appear here once it is ready."
        }
        admin={admin}
      />
    );
  }
  if (error && !info) {
    if (error.status === 403) {
      return (
        <Frame>
          <EmptyState icon="lock" title="You have no Sign access yet" body="Ask an admin to give you Sign access in Access." />
        </Frame>
      );
    }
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
          <Skeleton height={28} />
          <Skeleton height={28} />
          <Skeleton height={28} />
        </div>
      </Frame>
    );
  }
  const notReady = notReadyText(info);
  if (notReady && !adminRoute) return <Notice title={notReady.title} body={notReady.body} admin={admin} action={<Button onClick={loaded.reload}>Check again</Button>} />;
  if (notReady) {
    return (
      <Frame>
        <AdminPage onChanged={loaded.reload} />
      </Frame>
    );
  }
  return <Workspace info={info} route={route} reload={loaded.reload} />;
}
