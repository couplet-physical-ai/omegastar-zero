import { type ReactNode, useEffect, useRef, useState } from "react";

import { takeEarly } from "../../shell/early";
import { Link, useRouter } from "../../shell/router";
import { Button, EmptyState, SearchField, Skeleton, Tabs } from "../../ui";
import { errorText, signApi } from "./api";
import { DOCUMENT_STATUS, DOCUMENT_STATUSES, ROLE_LABEL, formatDateTime, formatWhen } from "./format";
import { DocStatus, PersonStatus, useSign } from "./parts";
import { paths } from "./routes";
import type { DocumentStatus, DocumentSummary } from "./types";

type Filter = DocumentStatus | "all";

interface ListState {
  key: string;
  items: DocumentSummary[];
  next: string | null;
  error: unknown;
  loading: boolean;
  more: boolean;
}

function filterLabel(filter: Filter, count: number | undefined): ReactNode {
  const name = filter === "all" ? "All" : DOCUMENT_STATUS[filter].plural;
  return (
    <>
      {name}
      {count !== undefined ? (
        <span className="sign-tab-count">
          <span className="sign-sr"> (</span>
          {count}
          <span className="sign-sr">)</span>
        </span>
      ) : null}
    </>
  );
}

function Recipients({ doc }: { doc: DocumentSummary }) {
  if (!doc.recipients.length) return <span className="sign-muted">No recipients yet</span>;
  return (
    <ul className="sign-people">
      {doc.recipients.map((person) => (
        <li key={person.id} className="sign-people__row">
          <span className="sign-people__name" title={`${person.email} · ${ROLE_LABEL[person.role]}`}>
            {person.name}
          </span>
          <PersonStatus status={person.status} role={person.role} />
        </li>
      ))}
    </ul>
  );
}

function Row({ doc }: { doc: DocumentSummary }) {
  const { navigate } = useRouter();
  return (
    <tr className="sign-row" onClick={(event) => !(event.target as HTMLElement).closest("a") && navigate(paths.document(doc.id))}>
      <td className="sign-cell--lead">
        <Link to={paths.document(doc.id)} className="sign-row__title">
          {doc.title}
        </Link>
        {doc.source !== "upload" ? <span className="sign-row__sub">{doc.source === "template" ? "From a template" : "From a public link"}</span> : null}
      </td>
      <td data-label="Status">
        <DocStatus status={doc.status} />
      </td>
      <td data-label="Recipients">
        <Recipients doc={doc} />
      </td>
      <td data-label="Sender">{doc.sender.name}</td>
      <td data-label="Updated">
        <time dateTime={doc.updated_at} title={formatDateTime(doc.updated_at)} className="sign-nowrap">
          {formatWhen(doc.updated_at)}
        </time>
      </td>
    </tr>
  );
}

/** The list's first page: every status, no search. The page may start it beside Sign's info. */
export const firstDocuments = () => signApi.documents({ status: undefined, q: undefined });

/** `/sign`: every document you sent or received, by status. */
export function DocumentList({ onNew }: { onNew: (() => void) | null }) {
  const { info, version } = useSign();
  const [filter, setFilter] = useState<Filter>("all");
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  const [state, setState] = useState<ListState>({ key: "", items: [], next: null, error: null, loading: true, more: false });
  const [retry, setRetry] = useState(0);
  const round = useRef(0);
  const key = `${filter}|${search.trim()}`;

  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed), 250);
    return () => clearTimeout(timer);
  }, [typed]);

  useEffect(() => {
    const mine = ++round.current;
    setState((old) => ({ ...old, loading: true, error: null }));
    const first = filter === "all" && !search.trim();
    (first ? takeEarly("sign/documents", firstDocuments) : signApi.documents({ status: filter === "all" ? undefined : filter, q: search.trim() || undefined })).then(
      (found) => mine === round.current && setState({ key, items: found.items, next: found.next_cursor, error: null, loading: false, more: false }),
      (error: unknown) => mine === round.current && setState((old) => ({ ...old, loading: false, error })),
    );
  }, [filter, search, key, version, retry]);

  const loadMore = async () => {
    if (!state.next) return;
    const mine = round.current;
    setState((old) => ({ ...old, more: true }));
    try {
      const found = await signApi.documents({ status: filter === "all" ? undefined : filter, q: search.trim() || undefined, cursor: state.next });
      if (mine === round.current) setState((old) => ({ ...old, items: [...old.items, ...found.items], next: found.next_cursor, more: false }));
    } catch (error) {
      if (mine === round.current) setState((old) => ({ ...old, more: false, error }));
    }
  };

  const counts = info.counts;
  const total = counts ? DOCUMENT_STATUSES.reduce((sum, status) => sum + counts[status], 0) : undefined;
  const fresh = state.key === key;
  const filters: Filter[] = ["all", ...DOCUMENT_STATUSES];

  let body: ReactNode;
  if (state.error && !state.items.length) {
    body = (
      <div className="sign-error" role="alert">
        <span>Documents could not be loaded. {errorText(state.error)}</span>
        <Button size="sm" onClick={() => setRetry((n) => n + 1)}>
          Try again
        </Button>
      </div>
    );
  } else if (!fresh && !state.items.length) {
    body = (
      <div className="sign-skeleton" aria-busy="true" aria-label="Loading documents">
        {[0, 1, 2, 3].map((n) => (
          <Skeleton key={n} height={28} />
        ))}
      </div>
    );
  } else if (fresh && !state.items.length) {
    body =
      filter !== "all" || search.trim() ? (
        <EmptyState
          icon="filter"
          title={`No ${filter === "all" ? "" : `${DOCUMENT_STATUS[filter].plural.toLowerCase()} `}documents${search.trim() ? ` match “${search.trim()}”` : ""}`}
          action={
            <Button
              size="sm"
              onClick={() => {
                setFilter("all");
                setTyped("");
                setSearch("");
              }}
            >
              Show all documents
            </Button>
          }
        />
      ) : (
        <EmptyState
          icon="doc"
          title="No documents yet"
          body="Upload a PDF, place the fields people fill in, and send it out for signature."
          action={
            onNew ? (
              <Button size="sm" variant="primary" icon="plus" onClick={onNew}>
                New document
              </Button>
            ) : undefined
          }
        />
      );
  } else {
    body = (
      <>
        <table className="sign-table" aria-label="Documents">
          <thead>
            <tr>
              <th scope="col">Title</th>
              <th scope="col">Status</th>
              <th scope="col">Recipients</th>
              <th scope="col">Sender</th>
              <th scope="col">Updated</th>
            </tr>
          </thead>
          <tbody>
            {state.items.map((doc) => (
              <Row key={doc.id} doc={doc} />
            ))}
          </tbody>
        </table>
        {state.next ? (
          <div className="sign-more">
            <Button size="sm" busy={state.more} onClick={() => void loadMore()}>
              Load more
            </Button>
          </div>
        ) : null}
      </>
    );
  }

  return (
    <div className="sign-main">
      <div className="sign-toolbar">
        <Tabs
          label="Filter documents by status"
          value={filter}
          onChange={(next) => setFilter(next as Filter)}
          tabs={filters.map((id) => ({ id, label: filterLabel(id, id === "all" ? total : counts?.[id]) }))}
        />
        <SearchField value={typed} onChange={setTyped} label="Search documents" placeholder="Search title or recipient" />
      </div>
      <div className="sign-card" role="tabpanel" aria-label={filter === "all" ? "All documents" : `${DOCUMENT_STATUS[filter].plural} documents`} aria-busy={state.loading || undefined}>
        {body}
      </div>
      <p className="sign-sr" role="status" aria-live="polite">
        {fresh && !state.loading ? `${state.items.length}${state.next ? "+" : ""} ${state.items.length === 1 ? "document" : "documents"}` : ""}
      </p>
    </div>
  );
}
