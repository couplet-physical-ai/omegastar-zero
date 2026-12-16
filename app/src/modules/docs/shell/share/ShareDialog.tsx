// Share a page or a space: its links, who has access (its own list or the one it inherits) and changes to that list,
// each saved at once and put back with the server's reason if refused. Admins also answer requests for access here.

import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { Lock } from "lucide-react";
import { Dialog } from "../../host/ui";
import { useMe, usePage } from "../../data/hooks";
import { atLeast, type DocSpace, type Grant, type Level, type Page, type PageAccess, type Principal } from "../../data/types";
import { docsRef } from "../nav";
import { docsShortLink, docsWebLink, docsWebLinkFor } from "../links";
import { DocsProblem, PopoverMark, Restricted, Skeleton } from "../ui";
import { cantAdd, grantOf, isPersonalKey, PERSONAL_ONLY, refusal, refusedPrincipals, setPageAccess, setSpaceAccess, usePageAccess, useSpaceAccess, withGrant, withLevel, without, type Refusal } from "./access";
import { AskFirst, CopyLink, GrantRow, RefusalLine } from "./parts";
import { Picker } from "./Picker";
import { PageRequests } from "./Requests";
import { RequestAccess } from "./RequestAccess";
import { andList, everyoneIn, principalLabel, restrictedButEveryone, sortGrants } from "./summary";
import "./share.css";

export type ShareTarget = { kind: "page"; page: Page } | { kind: "space"; space: DocSpace };

export interface ShareDialogProps {
  target: ShareTarget;
  onClose(): void;
}

export function ShareDialog({ target, onClose }: ShareDialogProps) {
  const title = target.kind === "page" ? `Share ${target.page.title || "Untitled"}` : `Share ${target.space.name || "Untitled space"}`;
  return (
    <Dialog open title={title} onClose={onClose} className="dx-share">
      <PopoverMark />
      {target.kind === "page" ? <PageShare page={target.page} /> : <SpaceShare space={target.space} />}
    </Dialog>
  );
}

/** The Share dialog for a page known only by its id (the tree, Trash): it opens once the page is in. */
export function PageShareDialog({ pageId, onClose }: { pageId: string; onClose(): void }) {
  const page = usePage(pageId).data;
  return page ? <ShareDialog target={{ kind: "page", page }} onClose={onClose} /> : null;
}

// ---------- shared wiring ----------

/** Whether a row is the person looking: their principal keys or person id (an older server's rows: their email). */
function useIsYou() {
  const me = useMe().data;
  return useMemo(() => {
    const keys = new Set(me?.principals ?? []);
    const id = me?.person?.id;
    const email = me?.person?.email?.toLowerCase();
    const sameEmail = (g: Grant) => !!email && !g.person?.id && g.person?.email?.toLowerCase() === email;
    return (g: Grant) => g.kind === "person" && (keys.has(g.principal) || (!!id && g.person?.id === id) || sameEmail(g));
  }, [me]);
}

const sameList = (a: Grant[], b: Grant[]) => a.length === b.length && a.every((g, i) => g.principal === b[i]?.principal && g.level === b[i]?.level);

/** A write refused for keys the server can't take: those rows go and the rest goes again once (unless that is
 *  the list as it was: an add from a stale list changes nothing); else the refusal. */
function writeLeavingOut(was: Grant[], next: Grant[], write: (g: Grant[]) => Promise<unknown>, said: (r: Refusal) => void): Promise<unknown> {
  return write(next).catch((e) => {
    const bad = new Set(refusedPrincipals(e));
    if (!bad.size) return said(refusal(e));
    said(cantAdd(andList(next.filter((g) => bad.has(g.principal)).map(principalLabel)) || "Someone"));
    const kept = next.filter((g) => !bad.has(g.principal));
    return sameList(kept, was) ? undefined : write(kept).catch((e2) => said(refusal(e2)));
  });
}

/** One list editor: every change is computed from the newest list, written at once, and explained if refused. */
function useListEditor(grants: Grant[] | undefined, write: (next: Grant[]) => Promise<unknown>) {
  const [problem, setProblem] = useState<Refusal | null>(null);
  const live = useRef({ grants, write });
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  live.current = { grants, write };
  const run = useCallback((p: Promise<unknown>) => {
    setProblem(null);
    p.catch((e) => setProblem(refusal(e)));
  }, []);
  const edit = useCallback((fn: (g: Grant[]) => Grant[]) => {
    const cur = live.current;
    if (!cur.grants) return;
    setProblem(null);
    void writeLeavingOut(cur.grants, fn(cur.grants), cur.write, setProblem);
  }, []);
  const onLevel = useCallback((principal: string, level: Level) => edit((gs) => withLevel(gs, principal, level)), [edit]);
  const onRemove = useCallback((principal: string) => edit((gs) => without(gs, principal)), [edit]);
  const onAdd = useCallback((p: Principal, level: Level) => edit((gs) => withGrant(gs, grantOf(p, level))), [edit]);
  const existing = useMemo(() => new Map((grants ?? []).map((g) => [g.principal, g.level] as const)), [grants]);
  return { problem, run, onLevel, onRemove, onAdd, existing };
}

function Grants({ grants, editable, isYou, onLevel, onRemove, pad }: { grants: Grant[]; editable: boolean; isYou(g: Grant): boolean; onLevel?(p: string, l: Level): void; onRemove?(p: string): void; pad?: boolean }) {
  const rows = useMemo(() => sortGrants(grants), [grants]);
  return (
    <ul className="dx-grants">
      {rows.map((g) => (
        <GrantRow key={g.principal} grant={g} you={isYou(g)} onLevel={editable ? onLevel : undefined} onRemove={editable ? onRemove : undefined} pad={pad} />
      ))}
    </ul>
  );
}

/** A personal space's page or the space itself: nobody can be added, so no list to edit, just the way to share. */
function PersonalOnly({ id, links }: { id: string; links: ReactNode }) {
  return (
    <>
      <div className="dx-share-links">{links}</div>
      <section className="dx-share-section" aria-labelledby={`who-${id}`}>
        <h3 className="dx-share-h" id={`who-${id}`}>
          Who has access
        </h3>
        <p className="dx-share-lede">
          <span className="dx-lock" aria-hidden>
            <Lock size={12} />
          </span>
          <span>{`${PERSONAL_ONLY.title} ${PERSONAL_ONLY.hint}`}</span>
        </p>
      </section>
    </>
  );
}

function Loading({ error, retry, what }: { error: unknown; retry(): void; what: string }) {
  if (error) return <DocsProblem error={error} onRetry={retry} what={what} className="dx-share-state" />;
  return <Skeleton rows={3} />;
}

// ---------- a page ----------

function inheritSentence(a: PageAccess): string {
  if (a.inherits_from.kind !== "page") return `Same as ${a.inherits_from.space.name}: everyone who can see the space.`;
  const from = `Same as the restricted page “${a.inherits_from.page?.title || "Untitled"}”`;
  const everyone = everyoneIn(a.grants);
  return everyone ? `${restrictedButEveryone(everyone.level, from)}.` : `${from}: only the people below.`;
}

function unrestrictQuestion(a: PageAccess, pageId: string): string {
  const from = a.inherits_from;
  if (from.kind === "page" && from.page && from.page.id !== pageId) return `It will follow “${from.page.title || "Untitled"}” again.`;
  return `Everyone who can see ${from.space.name} will see it.`;
}

function PageShare({ page }: { page: Page }) {
  const links = (
    <>
      <CopyLink label="Copy link" value={docsWebLink(page.space_key, page.id)} />
      <CopyLink label="Copy short link" value={docsShortLink(page.id)} />
    </>
  );
  if (isPersonalKey(page.space_key)) return <PersonalOnly id={page.id} links={links} />;
  return <TeamPageShare page={page} links={links} />;
}

function TeamPageShare({ page, links }: { page: Page; links: ReactNode }) {
  const q = usePageAccess(page.id);
  const a = q.data;
  const isYou = useIsYou();
  const target = useMemo(() => ({ id: page.id, space_key: page.space_key }), [page.id, page.space_key]);
  // Any change to an inherited list starts the page's own list from it.
  const ed = useListEditor(a?.grants, (grants) => setPageAccess(target, { restricted: true, grants }));
  // Restricting narrows: the inherited list without "everyone" (else it would restrict nothing).
  const restrict = () => a && ed.run(setPageAccess(target, { restricted: true, grants: a.grants.filter((g) => g.principal !== "everyone") }));
  const unrestrict = () => ed.run(setPageAccess(target, { restricted: false }));
  return (
    <>
      <div className="dx-share-links">{links}</div>
      {a?.can_manage && <Picker existing={ed.existing} onAdd={ed.onAdd} autoFocus note={a.restricted ? undefined : "Adding someone gives this page its own list, starting with everyone below."} />}
      <RefusalLine refusal={ed.problem} />
      <section className="dx-share-section" aria-labelledby={`who-${page.id}`}>
        <h3 className="dx-share-h" id={`who-${page.id}`}>
          Who has access
        </h3>
        {!a ? (
          <Loading error={q.error} retry={() => void q.refresh()} what="This page" />
        ) : a.restricted ? (
          <RestrictedList a={a} isYou={isYou} onLevel={ed.onLevel} onRemove={ed.onRemove} onUnrestrict={unrestrict} pageId={page.id} />
        ) : (
          <>
            <p className="dx-share-lede">{inheritSentence(a)}</p>
            <Grants grants={a.grants} editable={false} isYou={isYou} />
            {a.can_manage && (
              <div className="dx-share-act">
                <button type="button" className="btn" onClick={restrict}>
                  <Lock aria-hidden />
                  Restrict this page
                </button>
                <span className="dx-share-why">Only the people below will see it, and pages under it.</span>
              </div>
            )}
          </>
        )}
        {a && !a.can_manage && <ReadOnlyFoot pageId={page.id} level={a.my_level} />}
      </section>
      {a?.can_manage && <PageRequests pageId={page.id} />}
    </>
  );
}

function RestrictedList({ a, isYou, onLevel, onRemove, onUnrestrict, pageId }: { a: PageAccess; isYou(g: Grant): boolean; onLevel(p: string, l: Level): void; onRemove(p: string): void; onUnrestrict(): void; pageId: string }) {
  // Everyone in your organization on a restricted list: say so, and offer the simpler state right there.
  const everyone = everyoneIn(a.grants);
  const unrestrict = a.can_manage && <AskFirst label="Remove restriction" question={unrestrictQuestion(a, pageId)} onConfirm={onUnrestrict}>{everyone && <span className="dx-share-why">The list already includes everyone in your organization.</span>}</AskFirst>;
  return (
    <>
      <p className="dx-share-lede">
        <Restricted />
        {everyone ? `${restrictedButEveryone(everyone.level)}.` : "Restricted. Only the people below can see this page and the pages under it."}
      </p>
      {everyone && unrestrict}
      {a.grants.length ? <Grants grants={a.grants} editable={a.can_manage} isYou={isYou} onLevel={onLevel} onRemove={onRemove} /> : <p className="dx-share-why">No one is listed yet, so only space admins can see it.</p>}
      {a.space_admins.length > 0 && (
        <>
          <h4 className="dx-share-sub">Space admins (always have access)</h4>
          <Grants grants={a.space_admins} editable={false} isYou={isYou} pad={a.can_manage} />
        </>
      )}
      {!everyone && unrestrict}
    </>
  );
}

function ReadOnlyFoot({ pageId, level }: { pageId: string; level: Level }) {
  const [asking, setAsking] = useState(false);
  const canAsk = !atLeast(level, "edit");
  return (
    <div className="dx-share-readonly">
      <p className="dx-share-why">Only admins of this page can change who has access.</p>
      {canAsk && (asking ? <RequestAccess pageId={pageId} current={level} autoFocus /> : (
        <button type="button" className="btn" onClick={() => setAsking(true)}>
          Ask for edit access
        </button>
      ))}
    </div>
  );
}

// ---------- a space ----------

function SpaceShare({ space }: { space: DocSpace }) {
  const links = <CopyLink label="Copy link" value={docsWebLinkFor(docsRef.space(space.key))} />;
  if (space.kind === "personal" || isPersonalKey(space.key)) return <PersonalOnly id={space.key} links={links} />;
  return <TeamSpaceShare space={space} links={links} />;
}

function TeamSpaceShare({ space, links }: { space: DocSpace; links: ReactNode }) {
  const q = useSpaceAccess(space.key);
  const a = q.data;
  const isYou = useIsYou();
  const ed = useListEditor(a?.grants, (grants) => setSpaceAccess(space.key, grants));
  const name = space.name || "this space";
  return (
    <>
      <div className="dx-share-links">{links}</div>
      {a?.can_manage && <Picker existing={ed.existing} onAdd={ed.onAdd} autoFocus />}
      <RefusalLine refusal={ed.problem} />
      <section className="dx-share-section" aria-labelledby={`who-${space.key}`}>
        <h3 className="dx-share-h" id={`who-${space.key}`}>
          Who has access
        </h3>
        {!a ? (
          <Loading error={q.error} retry={() => void q.refresh()} what="This space" />
        ) : (
          <>
            <p className="dx-share-lede">Everyone below can see {name}, apart from pages restricted to fewer people.</p>
            <Grants grants={a.grants} editable={a.can_manage} isYou={isYou} onLevel={ed.onLevel} onRemove={ed.onRemove} />
            {!a.can_manage && <p className="dx-share-why">Only admins of this space can change who has access.</p>}
          </>
        )}
      </section>
    </>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
