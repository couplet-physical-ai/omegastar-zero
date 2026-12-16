import { useState } from "react";

import { useLoad } from "../../shell/useLoad";
import { Button, EmptyState, Skeleton, useToast } from "../../ui";
import { erpApi } from "./api";
import { formatMoney, formatWhen } from "./format";
import { DOCTYPE_TAB, LIST_KINDS } from "./kinds";
import { Confirm, errorText, locale } from "./parts";
import type { Approval, DoctypeSlug } from "./types";

const ACTION_DANGER = /reject|cancel|decline/i;

/** "Approve" as "approved"; an action with no known form reads "done: <action>". */
export function pastTense(action: string): string {
  const word = action.trim().toLowerCase();
  if (/^[a-z]+e$/.test(word)) return `${word}d`;
  if (/^[a-z]+$/.test(word)) return `${word}ed`;
  return `done: ${action}`;
}

export interface ApprovalsProps {
  version: number;
  onOpen: (doctype: DoctypeSlug, id: string) => void;
  onChanged: () => void;
}

/** Documents waiting for the caller's approval, newest first, with the workflow's actions inline. */
export function ApprovalsView({ version, onOpen, onChanged }: ApprovalsProps) {
  const toast = useToast();
  const loaded = useLoad(() => erpApi.approvals(), `approvals/${version}`);
  const [pending, setPending] = useState<{ approval: Approval; action: string } | null>(null);
  const items = loaded.data?.items ?? [];
  const loc = locale();

  const act = async () => {
    if (!pending) return;
    const { approval, action } = pending;
    await erpApi.act(approval.doctype, approval.id, action);
    toast({ message: `${approval.id} ${pastTense(action)}`, tone: "ok" });
    loaded.reload();
    onChanged();
  };

  let body;
  if (loaded.error && !loaded.data) {
    body = (
      <div className="erp-error" role="alert">
        <span>Approvals could not be loaded. {errorText(loaded.error)}</span>
        <Button size="sm" onClick={loaded.reload}>
          Try again
        </Button>
      </div>
    );
  } else if (!loaded.data) {
    body = (
      <div className="erp-skeleton" aria-busy="true" aria-label="Loading approvals">
        <Skeleton height={40} />
        <Skeleton height={40} />
      </div>
    );
  } else if (!items.length) {
    body = <EmptyState icon="check" title="Nothing is waiting for you" body="Purchase orders and bills that need your approval show up here." />;
  } else {
    body = (
      <ul className="erp-approvals" aria-label="Awaiting my approval">
        {items.map((approval) => {
          const kind = LIST_KINDS[DOCTYPE_TAB[approval.doctype]];
          return (
            <li key={`${approval.doctype}/${approval.id}`} className="erp-approval">
              <div className="erp-approval__main">
                <span className="erp-approval__title">
                  <span>{approval.title}</span>
                  {approval.total ? <span className="erp-num">{formatMoney(approval.total, loc)}</span> : null}
                </span>
                <span className="erp-approval__meta">
                  <button type="button" className="erp-inline-link" onClick={() => onOpen(approval.doctype, approval.id)}>
                    <span className="erp-sr">Open </span>
                    {kind.noun[0]?.toUpperCase()}
                    {kind.noun.slice(1)} <span className="erp-mono">{approval.id}</span>
                  </button>
                  {approval.requested_by ? ` · from ${approval.requested_by.name}` : ""} · {formatWhen(approval.modified, loc)}
                </span>
              </div>
              <div className="erp-approval__actions" role="group" aria-label={`Actions for ${approval.id}`}>
                {approval.actions.map((action, index) => (
                  <Button
                    key={action}
                    size="sm"
                    variant={index === 0 && !ACTION_DANGER.test(action) ? "primary" : "default"}
                    onClick={() => setPending({ approval, action })}
                  >
                    {action}
                    <span className="erp-sr"> {approval.id}</span>
                  </Button>
                ))}
              </div>
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <div className="erp-main">
      <div className="erp-card" aria-busy={loaded.loading || undefined}>
        {body}
      </div>
      <p className="erp-hint">
        <span className="erp-hint__part">
          CLI <code>omzero erp approvals-list</code>
        </span>
        <span className="erp-hint__part">
          MCP <code>erp_approvals_list</code>
        </span>
      </p>
      {pending ? (
        <Confirm
          title={`${pending.action} ${LIST_KINDS[DOCTYPE_TAB[pending.approval.doctype]].noun} ${pending.approval.id}?`}
          confirm={pending.action}
          back="Not now"
          danger={ACTION_DANGER.test(pending.action)}
          onConfirm={act}
          onClose={() => setPending(null)}
        >
          <p>
            {pending.approval.title}
            {pending.approval.total ? `, ${formatMoney(pending.approval.total, loc)}` : ""}.
          </p>
          <p>
            {ACTION_DANGER.test(pending.action)
              ? "It goes back to its author. Nothing is posted to the books."
              : "Approving can submit it, which posts it to the books. Cancelling it later posts a reversing entry."}
          </p>
        </Confirm>
      ) : null}
    </div>
  );
}
