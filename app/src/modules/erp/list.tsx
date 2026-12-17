import { type ReactNode, useEffect, useRef, useState } from "react";

import type { ApiError } from "../../api/client";
import { Button, Chip, EmptyState, SearchField, Skeleton } from "../../ui";
import { type DocTypes, erpApi } from "./api";
import { compareDecimals, formatDate, formatMoney, formatNumber, todayDate } from "./format";
import { type ListKind, agentHint, listQuery } from "./kinds";
import { Status, errorText, locale } from "./parts";
import { type ErpColumn, ErpTable, rowElement } from "./table";
import type { Bill, Customer, DoctypeSlug, Invoice, Item, Payment, PurchaseOrder, Supplier } from "./types";

type Row = DocTypes[DoctypeSlug];

function Title({ main, sub, mono }: { main: ReactNode; sub?: string | readonly (string | null | undefined)[] | null; mono?: boolean }) {
  const parts = (typeof sub === "string" ? [sub] : (sub ?? [])).filter((part): part is string => Boolean(part));
  return (
    <span className="erp-row-title">
      <span className="erp-row-title__main">{main}</span>
      {parts.length ? (
        <span className={mono ? "erp-row-title__sub erp-mono" : "erp-row-title__sub"}>
          {parts.map((part, index) => (
            <span key={part}>
              {index ? " · " : ""}
              <span className="erp-nowrap">{part}</span>
            </span>
          ))}
        </span>
      ) : null}
    </span>
  );
}

const day = (value: string | null | undefined) => <span className="erp-nowrap">{formatDate(value, locale())}</span>;

function Progress({ value, label }: { value: number; label: string }) {
  const clamped = Math.max(0, Math.min(100, value));
  return (
    <span className="erp-progress" role="img" aria-label={`${label} ${formatNumber(clamped, locale())}%`}>
      <span className="erp-progress__bar" aria-hidden="true">
        <span className="erp-progress__fill" style={{ width: `${clamped}%` }} />
      </span>
      <span aria-hidden="true">{formatNumber(clamped, locale())}%</span>
    </span>
  );
}

function Due({ doc }: { doc: Bill | Invoice }) {
  if (!doc.due_date) return null;
  const late = doc.state === "submitted" && compareDecimals(doc.outstanding.amount, "0") > 0 && doc.due_date < todayDate();
  if (!late) return <span className="erp-nowrap">{formatDate(doc.due_date, locale())}</span>;
  return (
    <span className="erp-overdue erp-nowrap">
      {formatDate(doc.due_date, locale())} · late
    </span>
  );
}

const money = (value: Parameters<typeof formatMoney>[0]) => <span className="erp-num">{formatMoney(value, locale())}</span>;

/** The columns of each list. The first column is the card title on a phone. */
export function columnsFor(doctype: DoctypeSlug): ErpColumn<Row>[] {
  switch (doctype) {
    case "purchase_order":
      return [
        { key: "order", header: "Order", render: (row) => <Title main={(row as PurchaseOrder).supplier_name} sub={row.id} mono /> },
        { key: "required", header: "Required by", render: (row) => day((row as PurchaseOrder).required_by) },
        { key: "received", header: "Received", render: (row) => ((row as PurchaseOrder).state === "submitted" ? <Progress value={(row as PurchaseOrder).received_percent} label="Received" /> : <span className="erp-muted">—</span>) },
        { key: "status", header: "Status", render: (row) => <Status doc={row as PurchaseOrder} /> },
        { key: "total", header: "Total", align: "right", render: (row) => money((row as PurchaseOrder).total) },
      ];
    case "bill":
      return [
        { key: "bill", header: "Bill", render: (row) => <Title main={(row as Bill).supplier_name} sub={[row.id, (row as Bill).bill_no]} mono /> },
        { key: "due", header: "Due", render: (row) => <Due doc={row as Bill} /> },
        { key: "status", header: "Status", render: (row) => <Status doc={row as Bill} /> },
        { key: "outstanding", header: "Outstanding", align: "right", phoneHidden: true, render: (row) => money((row as Bill).outstanding) },
        { key: "total", header: "Total", align: "right", render: (row) => money((row as Bill).total) },
      ];
    case "invoice":
      return [
        { key: "invoice", header: "Invoice", render: (row) => <Title main={(row as Invoice).customer_name} sub={row.id} mono /> },
        { key: "due", header: "Due", render: (row) => <Due doc={row as Invoice} /> },
        { key: "status", header: "Status", render: (row) => <Status doc={row as Invoice} /> },
        { key: "outstanding", header: "Outstanding", align: "right", phoneHidden: true, render: (row) => money((row as Invoice).outstanding) },
        { key: "total", header: "Total", align: "right", render: (row) => money((row as Invoice).total) },
      ];
    case "payment":
      return [
        { key: "payment", header: "Payment", render: (row) => <Title main={(row as Payment).party_name} sub={row.id} mono /> },
        { key: "date", header: "Date", render: (row) => day((row as Payment).date) },
        { key: "type", header: "Direction", render: (row) => ((row as Payment).type === "pay" ? "Paid out" : "Received") },
        { key: "mode", header: "Mode", render: (row) => (row as Payment).mode ?? "" },
        { key: "amount", header: "Amount", align: "right", render: (row) => money((row as Payment).amount) },
      ];
    case "supplier":
      return [
        { key: "name", header: "Supplier", render: (row) => <Title main={(row as Supplier).name} sub={[(row as Supplier).group, (row as Supplier).disabled ? "Disabled" : null]} /> },
        { key: "email", header: "Billing email", render: (row) => (row as Supplier).email ?? "" },
        { key: "currency", header: "Currency", render: (row) => (row as Supplier).currency ?? "" },
        { key: "outstanding", header: "Outstanding", align: "right", render: (row) => ((row as Supplier).outstanding ? money((row as Supplier).outstanding) : "") },
      ];
    case "customer":
      return [
        { key: "name", header: "Customer", render: (row) => <Title main={(row as Customer).name} sub={[(row as Customer).group, (row as Customer).disabled ? "Disabled" : null]} /> },
        { key: "email", header: "Billing email", render: (row) => (row as Customer).email ?? "" },
        { key: "currency", header: "Currency", render: (row) => (row as Customer).currency ?? "" },
        { key: "outstanding", header: "Outstanding", align: "right", render: (row) => ((row as Customer).outstanding ? money((row as Customer).outstanding) : "") },
      ];
    case "item":
      return [
        { key: "name", header: "Item", render: (row) => <Title main={(row as Item).name} sub={[row.id, (row as Item).disabled ? "Disabled" : null]} mono /> },
        { key: "group", header: "Group", render: (row) => (row as Item).group ?? "" },
        { key: "uom", header: "Unit", render: (row) => (row as Item).uom },
        { key: "rate", header: "Price", align: "right", render: (row) => ((row as Item).rate ? money((row as Item).rate) : "") },
      ];
  }
}

export interface ListViewProps {
  kind: ListKind;
  selected: string | null;
  /** Bumps after a change, so the list loads again. */
  version: number;
  onOpen: (id: string) => void;
  onCreate: (() => void) | null;
}

interface Page {
  query: string;
  items: Row[];
  next: string | null;
  error: ApiError | Error | null;
  loading: boolean;
  more: boolean;
}

export function ListView({ kind, selected, version, onOpen, onCreate }: ListViewProps) {
  const [filter, setFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [typed, setTyped] = useState("");
  const query = listQuery(kind, filter, search);
  const queryKey = JSON.stringify(query);
  const [page, setPage] = useState<Page>({ query: "", items: [], next: null, error: null, loading: true, more: false });
  const root = useRef<HTMLDivElement>(null);
  const round = useRef(0);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed), 250);
    return () => clearTimeout(timer);
  }, [typed]);

  useEffect(() => {
    const mine = ++round.current;
    setPage((old) => ({ ...old, loading: true, error: null }));
    erpApi.list(kind.doctype, JSON.parse(queryKey)).then(
      (found) => mine === round.current && setPage({ query: queryKey, items: found.items, next: found.next_cursor, error: null, loading: false, more: false }),
      (error: unknown) =>
        mine === round.current &&
        setPage((old) => ({ ...old, loading: false, error: error instanceof Error ? error : new Error(String(error)) })),
    );
  }, [kind.doctype, queryKey, version, retry]);

  const loadMore = async () => {
    if (!page.next) return;
    const mine = round.current;
    setPage((old) => ({ ...old, more: true }));
    try {
      const found = await erpApi.list(kind.doctype, { ...JSON.parse(queryKey), cursor: page.next });
      if (mine !== round.current) return;
      const first = found.items[0];
      setPage((old) => ({ ...old, items: [...old.items, ...found.items], next: found.next_cursor, more: false }));
      if (first) setTimeout(() => rowElement(root.current, first.id)?.focus());
    } catch (error) {
      if (mine === round.current) setPage((old) => ({ ...old, more: false, error: error instanceof Error ? error : new Error(String(error)) }));
    }
  };

  const hint = agentHint(kind, query);
  const chosen = kind.filters.find((entry) => entry.id === filter) ?? kind.filters[0];
  const fresh = page.query === queryKey;
  const filtered = filter !== "all" || search.trim() !== "";
  const plural = kind.label.toLowerCase();

  let body: ReactNode;
  if (page.error && !page.items.length) {
    body = (
      <div className="erp-error" role="alert">
        <span>{kind.label} could not be loaded. {errorText(page.error)}</span>
        <Button size="sm" onClick={() => setRetry((n) => n + 1)}>
          Try again
        </Button>
      </div>
    );
  } else if (!fresh && page.loading && !page.items.length) {
    body = (
      <div className="erp-skeleton" aria-busy="true" aria-label={`Loading ${plural}`}>
        {[0, 1, 2, 3].map((n) => (
          <Skeleton key={n} height={28} />
        ))}
      </div>
    );
  } else if (fresh && !page.items.length) {
    body = filtered ? (
      <EmptyState
        icon="filter"
        title={`No ${chosen && chosen.id !== "all" ? `${chosen.label.toLowerCase()} ` : ""}${plural}${search.trim() ? ` match “${search.trim()}”` : ""}`}
        action={
          <Button
            size="sm"
            onClick={() => {
              setFilter("all");
              setTyped("");
              setSearch("");
            }}
          >
            Show all {plural}
          </Button>
        }
      />
    ) : (
      <EmptyState
        icon="list"
        title={`No ${plural} yet`}
        action={onCreate ? <Button size="sm" variant="primary" icon="plus" onClick={onCreate}>New {kind.noun}</Button> : undefined}
      />
    );
  } else {
    body = (
      <>
        <ErpTable columns={columnsFor(kind.doctype)} rows={page.items} rowKey={(row) => row.id} label={kind.label} onOpen={(row) => onOpen(row.id)} selected={selected} />
        {page.next ? (
          <div className="erp-more">
            <Button size="sm" busy={page.more} onClick={() => void loadMore()}>
              Load more
            </Button>
          </div>
        ) : null}
      </>
    );
  }

  return (
    <div className="erp-main" ref={root}>
      <div className="erp-toolbar">
        {kind.filters.length > 1 ? (
          <ul className="erp-chips" aria-label={`Filter ${plural}`}>
            {kind.filters.map((entry) => (
              <li key={entry.id}>
                <Chip pressed={entry.id === filter} onClick={() => setFilter(entry.id)}>
                  {entry.label}
                </Chip>
              </li>
            ))}
          </ul>
        ) : null}
        <SearchField value={typed} onChange={setTyped} label={`Search ${plural}`} placeholder={`Search ${plural}`} />
      </div>
      <div className="erp-card" aria-busy={page.loading || undefined}>
        {body}
      </div>
      <p className="erp-sr" role="status" aria-live="polite">
        {fresh && !page.loading ? `${page.items.length}${page.next ? "+" : ""} ${page.items.length === 1 ? kind.noun : plural}` : ""}
      </p>
      <p className="erp-hint">
        <span className="erp-hint__part">
          CLI <code>{hint.cli}</code>
        </span>
        <span className="erp-hint__part">
          MCP <code>{hint.mcp}</code>
        </span>
      </p>
    </div>
  );
}
