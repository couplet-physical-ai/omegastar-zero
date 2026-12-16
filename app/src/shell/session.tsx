import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";

import { api } from "../api/client";
import { holds, PermissionsProvider } from "../ui/form/create";
import type { ServerModule } from "./nav";

export interface Me {
  id: string;
  email: string;
  name: string;
  roles: string[];
  permissions: string[];
  photo_url: string | null;
}

export interface Session {
  me: Me;
  isAdmin: boolean;
  /** `GET /api/modules`, or null until it answers (or when it failed). */
  modules: ServerModule[] | null;
  reloadModules: () => Promise<void>;
  signOut: () => Promise<void>;
}

const SessionContext = createContext<Session | null>(null);

export function SessionProvider({
  me,
  onSignOut,
  children,
}: {
  me: Me;
  onSignOut: () => Promise<void>;
  children: ReactNode;
}) {
  const [modules, setModules] = useState<ServerModule[] | null>(null);
  const reloadModules = useCallback(async () => {
    const page = await api.get<{ items: ServerModule[] }>("/api/modules");
    setModules(page.items);
  }, []);
  useEffect(() => {
    let live = true;
    api.get<{ items: ServerModule[] }>("/api/modules").then(
      (page) => live && setModules(page.items),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);
  const value = useMemo<Session>(
    () => ({ me, isAdmin: me.roles.includes("admin"), modules, reloadModules, signOut: onSignOut }),
    [me, modules, reloadModules, onSignOut],
  );
  const can = useCallback((permission: string) => holds(me.permissions, me.roles, permission), [me]);
  return (
    <SessionContext.Provider value={value}>
      <PermissionsProvider can={can}>{children}</PermissionsProvider>
    </SessionContext.Provider>
  );
}

/** The signed-in person and the server's modules; only inside the shell. */
export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useSession outside SessionProvider");
  return session;
}
