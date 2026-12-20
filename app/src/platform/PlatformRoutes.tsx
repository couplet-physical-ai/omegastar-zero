// Renders the platform's pages at `/p/<page id>`: no-code pages (sections bound to config APIs) and plugin pages
// (Module Federation remotes), with the plugin host installed for them.
import {
  Component,
  type ComponentType,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";

import { api } from "../api/client";
import { useOptionalSession } from "../shell/session";
import { EmptyState, PageHeader, Spinner, useToast } from "../ui";
import { loadPluginComponent } from "./federation";
import { refreshOnOpen, refreshPlatform, usePlatform } from "./nav";
import { type Actor, type HostV1, PluginScopeContext, createHost, installHost } from "./sdk";
import type { LayoutNode, PluginInput } from "./types";
import { useAsync } from "./useAsync";
import { NoCodeSection, isNoCodeView } from "./views/sections";

export const PAGE_PREFIX = "/p/";

export const isPlatformPath = (path: string): boolean => path.startsWith(PAGE_PREFIX);

/** `/p/<page id>?a=1` → the page id and its params; null for any other path. */
export function parsePagePath(pathname: string, search = ""): { page: string; params: Record<string, string> } | null {
  if (!isPlatformPath(pathname)) return null;
  let page: string;
  try {
    page = decodeURIComponent(pathname.slice(PAGE_PREFIX.length));
  } catch {
    return null;
  }
  if (!page) return null;
  return { page, params: Object.fromEntries(new URLSearchParams(search)) };
}

/** Moves the app to `path` the way a clicked link does: history entry plus a `popstate` the shell follows. */
export function navigate(path: string): void {
  window.history.pushState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

const subscribeLocation = (f: () => void) => {
  window.addEventListener("popstate", f);
  return () => window.removeEventListener("popstate", f);
};
const locationKey = () => `${window.location.pathname}${window.location.search}`;

function useLocationKey(): string {
  return useSyncExternalStore(subscribeLocation, locationKey, () => "/");
}

interface MeReply {
  id?: string;
  person_id?: string;
  email?: string;
  name?: string;
  roles?: string[];
  admin?: boolean;
}

const actorOf = (me: MeReply): Actor => {
  const roles = me.roles ?? [];
  return { personId: me.person_id ?? me.id ?? "", email: me.email ?? "", name: me.name ?? me.email ?? "", roles, admin: me.admin ?? roles.includes("admin") };
};

/** The signed-in person from the shell's session, set once the platform pages mount inside it. */
let sessionActor: Actor | null = null;

/** The SDK's actor: the session's signed-in person, or `GET /api/me` for a view mounted without a session. */
export async function loadActor(): Promise<Actor> {
  return sessionActor ?? actorOf(await api.get<MeReply>("/api/me"));
}

let toastSink: ((text: string, tone?: "neutral" | "good" | "bad") => void) | null = null;
let host: HostV1 | null = null;

/** Installs the plugin host once per window. */
export function ensureHost(): HostV1 {
  host ??= installHost(
    createHost({
      me: loadActor,
      navigate,
      toast: (text, opts) => toastSink?.(text, opts?.tone),
    }),
  );
  return host;
}

function useToastBridge() {
  const toast = useToast();
  useEffect(() => {
    toastSink = (text, tone) => toast({ message: text, tone: tone === "good" ? "ok" : tone === "bad" ? "error" : "neutral" });
    return () => {
      toastSink = null;
    };
  }, [toast]);
}

class Boundary extends Component<{ children: ReactNode; label: string }, { error: unknown }> {
  override state: { error: unknown } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  override render() {
    if (this.state.error) {
      const message = this.state.error instanceof Error ? this.state.error.message : String(this.state.error);
      return <EmptyState title={`${this.props.label} stopped working`} body={message} />;
    }
    return this.props.children;
  }
}

/** `plugin:<id>/<expose>` → the plugin and expose; null otherwise. */
export function pluginRef(component: string | undefined): { plugin: string; expose: string } | null {
  const m = /^plugin:([^/]+)\/(.+)$/.exec(component ?? "");
  return m?.[1] && m[2] ? { plugin: m[1], expose: m[2] } : null;
}

function PluginView({ plugin, expose, props }: { plugin: PluginInput; expose: string; props: Record<string, unknown> }) {
  const load = useCallback(() => loadPluginComponent(plugin, expose), [plugin, expose]);
  const loaded = useAsync<ComponentType<Record<string, unknown>>>(`${plugin.id}@${plugin.digest}/${expose}`, load);
  const scope = useMemo(() => ({ id: plugin.id, settings: plugin.settings }), [plugin.id, plugin.settings]);
  if (loaded.error) {
    const message = loaded.error instanceof Error ? loaded.error.message : String(loaded.error);
    return <EmptyState title={`Could not load ${plugin.id}`} body={message} />;
  }
  const C = loaded.data;
  if (!C) return <Spinner />;
  return (
    <PluginScopeContext.Provider value={scope}>
      <Boundary label={plugin.id}>
        <C {...props} />
      </Boundary>
    </PluginScopeContext.Provider>
  );
}

function Section({ node, params, page, plugins }: { node: LayoutNode; params: Record<string, string>; page: string; plugins: PluginInput[] }) {
  const ref = pluginRef(node.component);
  if (ref) {
    const plugin = plugins.find((p) => p.id === ref.plugin);
    if (!plugin) return <EmptyState title={`Plugin ${ref.plugin} is not available`} />;
    return <PluginView plugin={plugin} expose={ref.expose} props={{ node, page, params }} />;
  }
  if (isNoCodeView(node.component)) return <NoCodeSection node={node} params={params} />;
  return <EmptyState title={`Unknown section ${node.component ?? node.id}`} />;
}

/** Page ids this window loaded the layout again for, and those whose second load is over. */
const looks = new Map<string, Promise<void>>();
const looked = new Set<string>();

/**
 * A page the layout does not have. The window loads its layout once.
 * A plugin an admin turned on after that has pages this window has not seen.
 * So load the layout once more before saying the page is not there.
 */
function MissingPage({ page }: { page: string }) {
  const [, rerender] = useState(0);
  useEffect(() => {
    let live = true;
    let look = looks.get(page);
    if (look === undefined) {
      look = refreshPlatform().finally(() => looked.add(page));
      looks.set(page, look);
    }
    void look.finally(() => {
      if (live) rerender((n) => n + 1);
    });
    return () => {
      live = false;
    };
  }, [page]);
  if (!looked.has(page)) return <Spinner />;
  return (
    <EmptyState
      title="Page not found"
      body="This page does not exist, or it is not shared with you. Ask an admin if you need it."
    />
  );
}

/** The platform page for the current location (or `path`), or a not-found state. */
export function PlatformRoutes({ path }: { path?: string }) {
  useLocationKey();
  useToastBridge();
  ensureHost();
  const me = useOptionalSession()?.me ?? null;
  useEffect(() => {
    if (me) sessionActor = actorOf(me);
  }, [me]);
  const { layout, plugins, status, error } = usePlatform();
  const route = parsePagePath(path ?? window.location.pathname, path ? (path.split("?")[1] ?? "") : window.location.search);
  // Each open of a page may bring a plugin's new version: its new digest loads the new code (PluginView).
  const opened = route?.page ?? "";
  useEffect(() => {
    if (opened !== "") refreshOnOpen();
  }, [opened]);
  if (!route) return <EmptyState title="Page not found" />;
  const page = layout.pages[route.page];
  if (!page || page.hidden) {
    if (status === "loading" || status === "idle") return <Spinner />;
    if (status === "error") {
      const message = error instanceof Error ? error.message : String(error);
      return <EmptyState title="Could not load the layout" body={message} />;
    }
    return <MissingPage page={route.page} />;
  }
  const ref = pluginRef(page.component);
  if (ref) {
    const plugin = plugins.find((p) => p.id === ref.plugin);
    if (!plugin) return <EmptyState title={`Plugin ${ref.plugin} is not available`} />;
    const space = layout.spaces.find((s) => (s.nav ?? []).some((n) => n.page === page.id)) ?? { id: "", title: "" };
    return (
      <section className="pf-page" key={page.id}>
        <PluginView
          plugin={plugin}
          expose={ref.expose}
          props={{
            node: page,
            params: route.params,
            visible: true,
            space: { id: space.id, title: space.title ?? space.id },
            setParams: (p: Record<string, string>) => navigate(`${PAGE_PREFIX}${encodeURIComponent(page.id)}?${new URLSearchParams(p).toString()}`),
            setTitle: (t: string) => {
              document.title = t;
            },
            open: (r: { kind: string; params?: Record<string, string> }) =>
              navigate(`${PAGE_PREFIX}${encodeURIComponent(r.kind)}${r.params ? `?${new URLSearchParams(r.params).toString()}` : ""}`),
          }}
        />
      </section>
    );
  }
  const sections = (page.sections ?? []).filter((s) => !s.hidden);
  return (
    <section className="pf-page" key={page.id}>
      <PageHeader title={page.title ?? page.id} description={page.description} />
      {sections.length === 0 ? <EmptyState title="This page is empty" body="Add views to it in the builder." /> : null}
      {sections.map((s) => (
        <div className="pf-section" key={s.id}>
          {s.title ? <h2 className="pf-section__title">{s.title}</h2> : null}
          <Section node={s} params={route.params} page={page.id} plugins={plugins} />
        </div>
      ))}
    </section>
  );
}
