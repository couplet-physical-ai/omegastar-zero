import { type ReactNode, useCallback, useEffect, useState } from "react";

import { api, ApiError, setSetupToken } from "./api/client";
import { Login, type Providers } from "./auth/Login";
import { desktop, type Health, type Profile } from "./host";
import { InstallPage } from "./install/InstallPage";
import { signOutNotifications } from "./notifications/runtime";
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
  | { kind: "offline"; message: string };

async function signedIn(profile: Profile | null): Promise<Stage> {
  try {
    const me = await api.get<Me>("/api/me");
    return { kind: "shell", me, profile };
  } catch (failure) {
    if (!(failure instanceof ApiError) || failure.status !== 401) throw failure;
    const providers = await api.get<Providers>("/api/auth/providers").catch(() => ({ password: true, google: false }));
    return { kind: "login", providers, profile };
  }
}

/** Decides what the app opens on: the setup wizard, the sign-in page or the shell. */
export async function boot(): Promise<Stage> {
  if (desktop.isDesktop()) {
    const profile = await desktop.loadProfile();
    if (!profile) return { kind: "setup", host: { kind: "desktop", profile: null } };
    const health = await api.get<Health>("/healthz");
    if (health.mode === "setup") {
      setSetupToken(profile.setup_token);
      return { kind: "setup", host: { kind: "desktop", profile } };
    }
    return signedIn(profile);
  }
  const health = await api.get<Health>("/healthz");
  if (health.mode === "setup") {
    setSetupToken(webSetupToken());
    return { kind: "setup", host: { kind: "web" } };
  }
  return signedIn(null);
}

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
  const profile = stage.kind === "login" || stage.kind === "shell" ? stage.profile : null;
  const signOut = useCallback(async () => {
    await signOutNotifications().catch(() => undefined);
    await api.post("/api/auth/logout").catch(() => undefined);
    if (profile) await desktop.saveProfile({ ...profile, session: null });
    reboot();
  }, [profile, reboot]);
  const switchServer = () => setStage({ kind: "setup", host: { kind: "desktop", profile: null } });
  switch (stage.kind) {
    case "loading":
      return (
        <Centered>
          <Spinner />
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
      return <Wizard host={stage.host} onFinished={reboot} />;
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

export function Root() {
  return (
    <RouterProvider>
      {window.location.pathname === "/install" ? <InstallPage /> : <App />}
    </RouterProvider>
  );
}
