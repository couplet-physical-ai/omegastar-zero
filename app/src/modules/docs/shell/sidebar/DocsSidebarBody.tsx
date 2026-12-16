// Docs' column: the space switcher, Docs home, Starred, Recent, the
// space's Pages (the tree), Templates and Trash. Cached data shows at once; still placeholders only on a cold load.

import { useEffect, useMemo, useState } from "react";
import { CloudOff, House, LayoutTemplate, Trash2 } from "lucide-react";
import type { Session } from "../../host/omega";
import { data } from "../../host/omega";
import type { Actions } from "../../host/omega";
import { useMe, usePage, useSpace, useSpaces } from "../../data/hooks";
import { docsRef, lastDocsSpace } from "../nav";
import { DocsProblem, problemKind, type DocsProblemKind } from "../ui";
import { useYourSpace } from "../personal";
import { hereOf, isLit, pickSpace, sortSpaces, useOpen, type Here } from "./here";
import { ViewRow } from "./Rows";
import { PagesSection, RecentSection, StarredSection } from "./sections";
import { SpaceSwitcher } from "./SpaceSwitcher";
import "./docsSidebar.css";

interface Props {
  session: Session;
  actions: Actions;
}

/** Docs refuses everything until you sign in properly (403 docs_verified_required, or signed out). */
function gateOf(error: unknown): DocsProblemKind | null {
  if (!error) return null;
  const k = problemKind(error);
  return k === "sso" || k === "signed-out" ? k : null;
}

export function DocsSidebarBody({ session, actions }: Props) {
  const me = useMe();
  const gate = gateOf(me.error);
  if (gate)
    return (
      <div className="side-scroll docs-side">
        <DocsProblem kind={gate} onSignIn={() => void data.signIn().catch(() => {})} className="docs-side-problem" />
      </div>
    );
  return <DocsColumn session={session} actions={actions} />;
}

/** Offline: the browser says so, or a read just failed to reach the server. */
function useOffline(errors: unknown[]): boolean {
  const [down, setDown] = useState(() => typeof navigator !== "undefined" && navigator.onLine === false);
  useEffect(() => {
    const on = () => setDown(false);
    const off = () => setDown(true);
    addEventListener("online", on);
    addEventListener("offline", off);
    return () => {
      removeEventListener("online", on);
      removeEventListener("offline", off);
    };
  }, []);
  return down || errors.some((e) => !!e && problemKind(e) === "offline");
}

/** The space shown, and the page in front when it belongs to it (a `/d/` link names no space: its page does). */
function useShownSpace(here: Here) {
  const me = useMe();
  const spaces = useSpaces();
  const viaLink = usePage(here.kind === "docs.page" && !here.ds && here.pg ? here.pg : null);
  const frontSpace = here.ds ?? (here.pg ? (viaLink.data?.space_key ?? null) : null);
  const mine = useYourSpace(me.data, spaces.data);
  const key = pickSpace(frontSpace, lastDocsSpace(), me.data, spaces.data);
  const one = useSpace(key);
  const sorted = useMemo(() => sortSpaces(spaces.data?.items ?? [], mine), [spaces.data, mine]);
  const space = one.data ?? sorted.find((s) => s.key === key) ?? null;
  return {
    key,
    space,
    sorted,
    mine,
    cold: !space && (spaces.loading || one.loading || me.loading),
    pageId: here.kind === "docs.page" && frontSpace === key ? here.pg : null,
    errors: [me.error, spaces.error, one.error],
  };
}

function DocsColumn({ session, actions }: Props) {
  const here = hereOf(session);
  const onOpen = useOpen(session, actions);
  const v = useShownSpace(here);
  const offline = useOffline(v.errors);
  const names = useMemo(() => new Map(v.sorted.map((s) => [s.key, s.name] as const)), [v.sorted]);
  const list = { here, space: v.key, names, onOpen };
  // The switcher stays put above the scrolling list (the tree's reveal never scrolls it away).
  return (
    <>
      <div className="docs-side-top">
        <SpaceSwitcher space={v.space} spaces={v.sorted} cold={v.cold} mine={v.mine} onOpen={onOpen} />
      </div>
      <div className="side-scroll docs-side">
      {offline && (
        <p className="docs-side-note" role="status">
          <CloudOff size={12} aria-hidden />
          Offline · showing what was saved
        </p>
      )}
      <div className="side-group docs-nav">
        <ViewRow kind="home" label="Docs home" icon={House} on={isLit(here, docsRef.home())} onOpen={onOpen} />
      </div>
      <StarredSection {...list} />
      <RecentSection {...list} />
      {v.key && <PagesSection space={v.key} spaceName={v.space?.name || "this space"} level={v.space?.my_level ?? null} currentPageId={v.pageId} onOpen={onOpen} />}
      <div className="side-group docs-side-foot">
        <ViewRow kind="templates" ds={v.key} label="Templates" icon={LayoutTemplate} on={isLit(here, docsRef.templates(v.key))} onOpen={onOpen} />
        <ViewRow kind="trash" ds={v.key} label="Trash" icon={Trash2} on={isLit(here, docsRef.trash(v.key))} onOpen={onOpen} />
      </div>
      </div>
    </>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
