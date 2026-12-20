import { lazy, type ReactNode, Suspense, useCallback, useEffect, useState } from "react";

import { asProviders, loadProviders } from "./api/auth";
import { api, ApiError, setSetupToken } from "./api/client";
import { JoinPage, joinToken } from "./auth/Join";
import { Login, type Providers } from "./auth/Login";
import { desktop, type Health, type Profile } from "./host";
import { InstallPage } from "./install/InstallPage";
import { signOutNotifications } from "./notifications/runtime";
import { claimDevice, forgetOnSignOut, watchPerson } from "./signout";
import { webSetupToken, Wizard, type WizardHost } from "./setup/Wizard";
import { errorText } from "./setup/screens";
import { Logo } from "./shell/Logo";
import { RouterProvider } from "./shell/router";
import { type Me, SessionProvider } from "./shell/session";
import { Shell } from "./shell/Shell";
import { Button, EmptyState, Spinner, ToastProvider } from "./ui";

type Stage =
  | { kind: "loading" }
  | { kind: "setup"; host: WizardHost }
  | { kind: "login"; providers: Providers; profile: Profile | null }
  | { kind: "shell"; me: Me; profile: Profile | null }
  | { kind: "offline"; message: string }
  | { kind: "starting" };

/** How often the app looks again while the server is starting. */
const STARTING_RETRY_MS = 3000;

/** Sign-in needs Keycloak: while it is starting (after a reboot), the app waits instead of failing. */
export function signInStarting(health: Health): boolean {
  return health.mode === "starting" && health.services?.keycloak === "starting";
}

/**
 * The server's health. With the Google-only lock on, a signed-out caller gets a bare 401 and no version.
 * The server is there and wants sign-in, so the app goes on to its sign-in screen.
 */
export async function readHealth(): Promise<Health> {
  try {
    return await api.get<Health>("/healthz");
  } catch (failure) {
    if (failure instanceof ApiError && failure.status === 401) return { ok: true, version: "", mode: "ready", locked: true };
    throw failure;
  }
}

/**
 * Asks who is signed in. Boot sends this beside `/healthz` instead of after it: `/api/me` answers
 * `service_starting` itself, and the answer is only read once health says the server is past setup.
 * A failure is caught here so an unread answer (setup, or a health failure) is not an unhandled rejection.
 */
function askMe(): Promise<Me> {
  const me = api.get<Me>("/api/me");
  me.catch(() => undefined);
  return me;
}

async function signedIn(profile: Profile | null, asked: Promise<Me>): Promise<Stage> {
  try {
    const me = await asked;
    // A different person than this device last showed finds none of the last one's data.
    await claimDevice(me.id, !desktop.isDesktop());
    return { kind: "shell", me, profile };
  } catch (failure) {
    if (failure instanceof ApiError && failure.code === "service_starting") return { kind: "starting" };
    if (!(failure instanceof ApiError) || failure.status !== 401) throw failure;
    // The stored session is over: it ended on the server, or it expired.
    // The app sends it on every request, and the server refuses a request whose session does not check out,
    // sign-in included. So forget it first.
    const fresh = profile?.session ? { ...profile, session: null } : profile;
    if (fresh !== profile && fresh) await desktop.saveProfile(fresh);
    const providers = await loadProviders().catch(() => asProviders(undefined));
    return { kind: "login", providers, profile: fresh };
  }
}

/** Decides what the app opens on: the setup wizard, the sign-in page or the shell. */
export async function boot(): Promise<Stage> {
  if (desktop.isDesktop()) {
    const profile = await desktop.loadProfile();
    if (!profile) return { kind: "setup", host: { kind: "desktop", profile: null } };
    const me = askMe();
    const health = await readHealth();
    if (health.mode === "setup") {
      setSetupToken(profile.setup_token);
      return { kind: "setup", host: { kind: "desktop", profile } };
    }
    if (signInStarting(health)) return { kind: "starting" };
    return signedIn(profile, me);
  }
  const me = askMe();
  const health = await readHealth();
  if (health.mode === "setup") {
    setSetupToken(webSetupToken());
    return { kind: "setup", host: { kind: "web" } };
  }
  if (signInStarting(health)) return { kind: "starting" };
  return signedIn(null, me);
}

/** Who the server says is signed in now; `null` for nobody (401). */
async function whoIsIn(): Promise<string | null> {
  try {
    return (await api.get<Me>("/api/me")).id;
  } catch (failure) {
    if (failure instanceof ApiError && failure.status === 401) return null;
    throw failure;
  }
}

/**
 * Starts the window over on the home page. Sign-out, pairing with a server and a change of the signed-in person
 * (see `watchPerson`) do this instead of a re-render.
 * Pages, plugins, module stores, search results, drafts and open rooms all live in this window's memory.
 * After the reload none of them is left for the next person or server. The home page, not the current path,
 * so the next person does not land on the page the last one had open.
 */
export const freshWindow = {
  start(): void {
    window.location.replace("/");
  },
};

function Centered({ children }: { children: ReactNode }) {
  return (
    <div className="boot">
      <Logo size={28} />
      {children}
    </div>
  );
}

export function App() {
  const [stage, setStage] = useState<Stage>({ kind: "loading" });
  const reboot = useCallback(() => {
    boot().then(setStage, (failure: unknown) => setStage({ kind: "offline", message: errorText(failure) }));
  }, []);
  useEffect(reboot, [reboot]);
  useEffect(() => {
    if (stage.kind !== "starting") return undefined;
    const timer = setTimeout(reboot, STARTING_RETRY_MS);
    return () => clearTimeout(timer);
  }, [stage, reboot]);
  const profile = stage.kind === "login" || stage.kind === "shell" ? stage.profile : null;
  const person = stage.kind === "shell" ? stage.me.id : null;
  // The window belongs to one person: someone else signed in (another tab, a session that ended) starts it over.
  useEffect(() => {
    if (person === null) return undefined;
    return watchPerson(person, { whoIsIn, startOver: () => freshWindow.start() });
  }, [person]);
  const signOut = useCallback(async () => {
    await signOutNotifications().catch(() => undefined);
    await api.post("/api/auth/logout").catch(() => undefined);
    if (profile) await desktop.saveProfile({ ...profile, session: null });
    if (person !== null) await forgetOnSignOut(person, !desktop.isDesktop());
    freshWindow.start();
  }, [profile, person]);
  const switchServer = () => setStage({ kind: "setup", host: { kind: "desktop", profile: null } });
  switch (stage.kind) {
    case "loading":
      return (
        <Centered>
          <Spinner />
        </Centered>
      );
    case "starting":
      return (
        <Centered>
          <p className="boot__note">The server is starting…</p>
        </Centered>
      );
    case "offline":
      return (
        <Centered>
          <EmptyState
            title="Cannot reach the server"
            body={stage.message}
            action={
              <div className="row">
                <Button variant="primary" onClick={reboot}>
                  Try again
                </Button>
                {desktop.isDesktop() ? <Button onClick={switchServer}>Use another server</Button> : null}
              </div>
            }
          />
        </Centered>
      );
    case "setup":
      // Pairing may have switched the server: the new one starts in a fresh window.
      return <Wizard host={stage.host} onFinished={() => freshWindow.start()} />;
    case "login":
      return (
        <Login
          providers={stage.providers}
          googleUrl={desktop.isDesktop() ? null : "/api/auth/google/start"}
          onSwitchServer={desktop.isDesktop() ? switchServer : undefined}
          onSignedIn={async (answer) => {
            if (stage.profile && answer.session) await desktop.saveProfile({ ...stage.profile, session: answer.session });
            reboot();
          }}
        />
      );
    case "shell":
      return (
        <ToastProvider>
          <SessionProvider me={stage.me} onSignOut={signOut}>
            <Shell />
          </SessionProvider>
        </ToastProvider>
      );
  }
}

const DrivePublicLink = lazy(() => import("./modules/drive/public"));

/** The token of a Drive public link, `/drive/s/<token>`: that page opens without signing in. */
export function drivePublicToken(pathname: string): string | null {
  const match = /^\/drive\/s\/([^/]+)\/?$/.exec(pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export function Root() {
  const path = window.location.pathname;
  const invite = joinToken(path);
  const shared = drivePublicToken(path);
  let page: ReactNode;
  if (path === "/install") page = <InstallPage />;
  else if (invite) page = <JoinPage token={invite} />;
  else if (shared)
    page = (
      <Suspense
        fallback={
          <Centered>
            <Spinner />
          </Centered>
        }
      >
        <DrivePublicLink token={shared} />
      </Suspense>
    );
  else page = <App />;
  return <RouterProvider>{page}</RouterProvider>;
}
