// People asking for access to this page: who, what they asked for, their note, when, and in words what a grant gives
// and where (the space, an ancestor, this page). Grant (at a level, or on this page only) or Deny. Admins only.

import { memo, useCallback, useState } from "react";
import type { AccessRequest, GrantScope, Level } from "../../data/types";
import { Ago, Avatar, personLabel } from "../ui";
import { denyRequest, grantRequest, refusal, useAccessRequests, type Refusal } from "./access";
import { LevelSelect, RefusalLine } from "./parts";

const WANTS: Record<Level, string> = { view: "Wants to view", comment: "Wants to comment", edit: "Wants to edit", admin: "Wants to manage access" };
const OPEN = (r: AccessRequest) => r.status !== "granted" && r.status !== "denied";
const ACCESS: Record<Level, string> = { view: "view access", comment: "comment access", edit: "edit access", admin: "admin access" };

/** Where a grant lands, as words: "all of Engineering", "Runbooks and the pages under it", "this page only". */
function whereWords(scope: GrantScope | undefined, pageOnly: boolean): string {
  if (pageOnly || !scope || scope.kind === "page") return "this page only";
  if (scope.kind === "ancestor") return `${scope.page?.title?.trim() || "Untitled"} and the pages under it`;
  return `all of ${scope.space.name}`;
}

/** "Gives Dana view access to all of Engineering". */
export const grantWords = (r: AccessRequest, level: Level, pageOnly: boolean) => `Gives ${personLabel(r.person)} ${ACCESS[level]} to ${whereWords(r.grant_scope, pageOnly)}`;

export function PageRequests({ pageId }: { pageId: string }) {
  const q = useAccessRequests(true);
  const [problem, setProblem] = useState<Refusal | null>(null);
  const items = (q.data?.items ?? []).filter((r) => r.page?.id === pageId && OPEN(r));
  const act = useCallback((p: Promise<unknown>) => {
    setProblem(null);
    p.catch((e) => setProblem(refusal(e)));
  }, []);
  const onGrant = useCallback((r: AccessRequest, level: Level, pageOnly: boolean) => act(grantRequest(r, level, pageOnly)), [act]);
  const onDeny = useCallback((r: AccessRequest) => act(denyRequest(r)), [act]);
  if (!items.length && !problem) return null;
  return (
    <section className="dx-share-section" aria-labelledby={`req-${pageId}`}>
      <h3 className="dx-share-h" id={`req-${pageId}`}>
        Asking for access {items.length > 0 && <span className="dx-share-n">{items.length}</span>}
      </h3>
      <RefusalLine refusal={problem} />
      <ul className="dx-grants">
        {items.map((r) => (
          <RequestRow key={r.id} r={r} onGrant={onGrant} onDeny={onDeny} />
        ))}
      </ul>
    </section>
  );
}

const RequestRow = memo(function RequestRow({ r, onGrant, onDeny }: { r: AccessRequest; onGrant(r: AccessRequest, l: Level, pageOnly: boolean): void; onDeny(r: AccessRequest): void }) {
  const [level, setLevel] = useState<Level>(r.level);
  const [pageOnly, setPageOnly] = useState(false);
  const name = personLabel(r.person);
  const wide = !!r.grant_scope && r.grant_scope.kind !== "page";
  return (
    <li className="dx-req">
      <Avatar person={r.person} size={28} />
      <div className="dx-grant-who">
        <span className="dx-grant-name">{name}</span>
        <span className="dx-grant-sub">
          {WANTS[r.level]} · <Ago ts={r.created_at} />
        </span>
      </div>
      <div className="dx-req-actions">
        <LevelSelect value={level} onChange={setLevel} label={`Access to give ${name}`} />
        <button type="button" className="btn" onClick={() => onGrant(r, level, pageOnly)} aria-label={`Grant ${name} access`}>
          Grant
        </button>
        <button type="button" className="btn ghost" onClick={() => onDeny(r)} aria-label={`Deny ${name}`}>
          Deny
        </button>
      </div>
      {r.message?.trim() && <p className="dx-req-msg">“{r.message.trim()}”</p>}
      <p className="dx-req-scope">
        <span>{grantWords(r, level, pageOnly)}</span>
        {wide && (
          <label className="dx-req-only">
            <input type="checkbox" checked={pageOnly} onChange={(e) => setPageOnly(e.target.checked)} />
            This page only
          </label>
        )}
      </p>
    </li>
  );
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
