import type { ReactNode } from "react";

import { Button, EmptyState, Skeleton } from "../../ui";
import { errorText } from "./api";
import { ROLE_LABEL, formatDateTime, formatWhen } from "./format";
import { PersonStatus } from "./parts";
import type { WaitingDocument } from "./types";

/** The waiting list as `Workspace` loads it: `null` while loading. */
export interface WaitingState {
  items: WaitingDocument[] | null;
  error: unknown;
  reload: () => void;
}

function Row({ item }: { item: WaitingDocument }) {
  return (
    <tr className="sign-row" onClick={(event) => !(event.target as HTMLElement).closest("a") && window.open(item.url, "_blank", "noopener")}>
      <td className="sign-cell--lead">
        <a href={item.url} target="_blank" rel="noopener noreferrer" className="sign-row__title">
          {item.title}
        </a>
        <span className="sign-row__sub">You {item.role === "signer" ? "sign" : `are the ${ROLE_LABEL[item.role].toLowerCase()}`}</span>
      </td>
      <td data-label="Status">
        <PersonStatus status={item.status} role={item.role} />
      </td>
      <td data-label="From">{item.sender.name || item.sender.email}</td>
      <td data-label="Sent">
        <time dateTime={item.sent_at} title={formatDateTime(item.sent_at)} className="sign-nowrap">
          {formatWhen(item.sent_at)}
        </time>
      </td>
      <td data-label="Action">
        <a href={item.url} target="_blank" rel="noopener noreferrer" aria-label={`Open ${item.title} to sign`}>
          Open to sign
        </a>
      </td>
    </tr>
  );
}

/** `/sign/waiting`: documents others sent you that wait for your signature, each opening your signing page. */
export function WaitingList({ waiting }: { waiting: WaitingState }) {
  let body: ReactNode;
  if (waiting.error && !waiting.items) {
    body = (
      <div className="sign-error" role="alert">
        <span>Documents waiting for you could not be loaded. {errorText(waiting.error)}</span>
        <Button size="sm" onClick={waiting.reload}>
          Try again
        </Button>
      </div>
    );
  } else if (!waiting.items) {
    body = (
      <div className="sign-skeleton" aria-busy="true" aria-label="Loading documents waiting for you">
        {[0, 1, 2].map((n) => (
          <Skeleton key={n} height={28} />
        ))}
      </div>
    );
  } else if (!waiting.items.length) {
    body = <EmptyState icon="doc" title="Nothing waiting for you" body="When someone sends you a document to sign, it shows up here with a link to sign it." />;
  } else {
    body = (
      <table className="sign-table" aria-label="Waiting for you">
        <thead>
          <tr>
            <th scope="col">Title</th>
            <th scope="col">Status</th>
            <th scope="col">From</th>
            <th scope="col">Sent</th>
            <th scope="col">
              <span className="sign-sr">Action</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {waiting.items.map((item) => (
            <Row key={`${item.document_id}/${item.recipient_id}`} item={item} />
          ))}
        </tbody>
      </table>
    );
  }
  return (
    <div className="sign-main">
      <div className="sign-card">{body}</div>
    </div>
  );
}
