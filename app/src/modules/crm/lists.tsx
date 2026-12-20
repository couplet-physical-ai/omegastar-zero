import { useEffect, useState } from "react";

import { useLoad } from "../../shell/useLoad";
import { Button, EmptyState, SearchField, Table, useToast, type Column } from "../../ui";
import { useUnavailable } from "./health";
import { crm, errorText, personName, type Company, type Person } from "./api";
import { CreateDialog, LoadError, LoadingRows, NOUN, OwnerFilter, OwnerName, RecordSheet, useCanWrite, type AnyRecord } from "./record";

const PLURAL = { companies: "companies", people: "people" } as const;
/** Records per page of a list; "Show more" reads the next. */
const PAGE = 100;

/** Waits a moment after typing stops, so each key press is not a request. */
function useSettled(value: string, ms = 250): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

export function RecordList({ kind }: { kind: "companies" | "people" }) {
  const toast = useToast();
  const canWrite = useCanWrite();
  const [text, setText] = useState("");
  const q = useSettled(text.trim());
  const [owner, setOwner] = useState("");
  // People have no owner; companies filter by it.
  const ownerId = kind === "companies" && owner ? owner : undefined;
  const page = useLoad(() => crm.list(kind, { q: q || undefined, owner_id: ownerId, limit: PAGE }), `${kind}:${q}:${ownerId ?? ""}`);
  const waitForStatus = useUnavailable(page.error);
  // Company names are read for the people column when a person on the page has a company.
  const needNames = kind === "people" && ((page.data?.items ?? []) as Person[]).some((p) => p.company_id);
  const companies = useLoad(() => (needNames ? crm.listAll("companies") : Promise.resolve(null)), `names:${kind}:${needNames}`);
  const companyName = new Map((companies.data ?? []).map((c) => [c.id, c.name]));
  // Pages after the first, kept only while the first page they follow is the one shown; a reload starts over.
  const [extra, setExtra] = useState<{ base: unknown; items: AnyRecord[]; cursor: string | null } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const own = extra && extra.base === page.data ? extra : null;
  const cursor = own ? own.cursor : (page.data?.next_cursor ?? null);
  async function more() {
    if (!cursor) return;
    setLoadingMore(true);
    try {
      const next = await crm.list(kind, { q: q || undefined, owner_id: ownerId, limit: PAGE, cursor });
      setExtra({ base: page.data, items: [...(own?.items ?? []), ...(next.items as AnyRecord[])], cursor: next.next_cursor });
    } catch (e) {
      toast({ message: "Could not load more", hint: errorText(e), tone: "error" });
    } finally {
      setLoadingMore(false);
    }
  }
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<AnyRecord | null>(null);
  const reload = () => {
    page.reload();
    companies.reload();
  };

  const columns: Column<AnyRecord>[] =
    kind === "companies"
      ? [
          { key: "name", header: "Name", render: (r) => (r as Company).name },
          { key: "domain", header: "Domain", render: (r) => (r as Company).domain ?? "" },
          { key: "owner", header: "Owner", render: (r) => <OwnerName id={(r as Company).owner_id} /> },
        ]
      : [
          { key: "name", header: "Name", render: (r) => personName(r as Person) },
          { key: "email", header: "Email", render: (r) => (r as Person).email ?? "" },
          { key: "title", header: "Job title", render: (r) => (r as Person).job_title ?? "" },
          { key: "company", header: "Company", render: (r) => companyName.get((r as Person).company_id ?? "") ?? "" },
        ];
  const items = [...((page.data?.items ?? []) as AnyRecord[]), ...(own?.items ?? [])];
  const noun = NOUN[kind];
  const empty = q || ownerId ? (
    <EmptyState title={`No ${PLURAL[kind]} match`} body={ownerId ? "Try another search or owner." : "Try another search."} />
  ) : (
    <EmptyState
      title={`No ${PLURAL[kind]} yet`}
      body={canWrite ? "Add one to start." : `${PLURAL[kind].charAt(0).toUpperCase()}${PLURAL[kind].slice(1)} show here once someone adds them.`}
      action={canWrite ? <Button onClick={() => setAdding(true)}>Add {noun}</Button> : undefined}
    />
  );

  return (
    <div className="crm-page">
      <div className="crm-toolbar">
        <SearchField className="crm-search" value={text} onChange={setText} placeholder={`Search ${PLURAL[kind]}`} />
        {kind === "companies" ? <OwnerFilter value={owner} onChange={setOwner} /> : null}
        {canWrite ? (
          <Button variant="primary" onClick={() => setAdding(true)}>
            Add {noun}
          </Button>
        ) : null}
      </div>
      {(page.loading && !page.data) || (page.error && waitForStatus) ? (
        <LoadingRows label={`Loading ${kind === "companies" ? "companies" : "people"}`} />
      ) : page.error && !page.data ? (
        <LoadError error={page.error} onRetry={page.reload} />
      ) : (
        <>
          <Table label={kind === "companies" ? "Companies" : "People"} columns={columns} rows={items} rowKey={(r) => r.id} onRowClick={setOpen} empty={empty} />
          {cursor ? (
            <div className="crm-actions crm-more">
              <Button disabled={loadingMore} onClick={() => void more()}>
                {loadingMore ? "Loading…" : "Show more"}
              </Button>
            </div>
          ) : null}
        </>
      )}
      {adding ? (
        <CreateDialog
          kind={kind}
          onClose={() => setAdding(false)}
          onSaved={(r) => {
            setAdding(false);
            reload();
            setOpen(r);
          }}
        />
      ) : null}
      {open ? <RecordSheet key={open.id} kind={kind} record={open} onClose={() => setOpen(null)} onChanged={reload} /> : null}
    </div>
  );
}
