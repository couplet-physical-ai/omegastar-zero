import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { api } from "../api/client";
import { endChatSession, endChatSessionSoon, keepChatSession } from "../modules/chat/lifetime";
import { endCallOf, endCallSoon, keepCall } from "../modules/meet/active";
import { holds, PermissionsProvider } from "../ui/form/create";
import { forgetGates } from "./gate";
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
  // Chat keeps its event queue past the Chat page, and a meeting call goes on past the Meetings page.
  // Both end when another person signs in, and on sign-out below.
  // They also end when this view goes away, as when an expired session sends the app back to sign-in.
  const chatOwner = useRef(me.id);
  useEffect(() => {
    if (chatOwner.current === me.id) return;
    void endChatSession(chatOwner.current);
    endCallOf(chatOwner.current);
    forgetGates();
    chatOwner.current = me.id;
  }, [me.id]);
  useEffect(() => {
    keepChatSession(me.id);
    keepCall(me.id);
    return () => {
      endChatSessionSoon(me.id);
      endCallSoon(me.id);
    };
  }, [me.id]);
  // Sent before the sign-out request, which is not held up waiting for chat.
  const signOut = useCallback(() => {
    void endChatSession(me.id);
    endCallOf(me.id);
    forgetGates();
    return onSignOut();
  }, [me.id, onSignOut]);
  const value = useMemo<Session>(
    () => ({ me, isAdmin: me.roles.includes("admin"), modules, reloadModules, signOut }),
    [me, modules, reloadModules, signOut],
  );
  const can = useCallback((permission: string) => holds(me.permissions, me.roles, permission), [me]);
  return (
    <SessionContext.Provider value={value}>
      <PermissionsProvider can={can}>{children}</PermissionsProvider>
    </SessionContext.Provider>
  );
}

/** The session inside the shell, or null for a view mounted without one (the plugin harness, some tests). */
export function useOptionalSession(): Session | null {
  return useContext(SessionContext);
}

/** The signed-in person and the server's modules; only inside the shell. */
export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useSession outside SessionProvider");
  return session;
}
