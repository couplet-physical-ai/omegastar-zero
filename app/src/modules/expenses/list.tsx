import { useEffect, useRef, useState, type Dispatch, type DragEvent, type SetStateAction } from "react";

import { api } from "../../api/client";
import { useLoad } from "../../shell/useLoad";
import { useSession } from "../../shell/session";
import { Button, Dialog, EmptyState, IconButton, PeoplePicker, Select, Skeleton, Spinner, Table, useToast, type Column } from "../../ui";
import { lookupPerson } from "../../ui/peopleSearch";
import { canChange, useExpenseAccess } from "./access";
import { ACCEPT, STATUSES, errorText, filterQuery, oversize, prepare, readFile, type Expense, type ExpensePage, type Filters, type Policy, type ReadResult, type Totals } from "./api";
import { formatDate, formatMoney } from "../erp/format";
import { ExpenseForm } from "./form";
import { FilePick } from "./pick";

const STATUS_LABEL = Object.fromEntries(STATUSES.map((s) => [s.value, s.label]));

/** A person's name from the directory; never their id, even when the person has left the directory. */
function PersonName({ id, name: sent }: { id: string; name?: string | null }) {
  const { me } = useSession();
  const mine = id === me.id;
  const [name, setName] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    // The server names the person on the expense; the directory is asked only when it did not say.
    if (mine || sent !== undefined) return undefined;
    let live = true;
    void lookupPerson(id).then((p) => live && setName(p?.name ?? null));
    return () => {
      live = false;
    };
  }, [id, mine, sent]);
  if (mine) return <>{me.name}</>;
  if (sent !== undefined) return <>{sent ?? "Unknown person"}</>;
  return <>{name === undefined ? "" : (name ?? "Unknown person")}</>;
}

/** "All months", then this month and the 23 before it as `Dec 2026`; a picked month further back stays listed. */
const monthLabel = (y: number, m: number) => new Intl.DateTimeFormat(undefined, { month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(y, m, 1)));

export function monthOptions(picked: string, now = new Date()): { value: string; label: string }[] {
  const out = [{ value: "", label: "All months" }];
  for (let i = 0; i < 24; i += 1) {
    const d = new Date(Date.UTC(now.getFullYear(), now.getMonth() - i, 1));
    const value = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    out.push({ value, label: monthLabel(d.getUTCFullYear(), d.getUTCMonth()) });
  }
  const match = /^(\d{4})-(\d{2})$/.exec(picked);
  if (match && !out.some((o) => o.value === picked)) out.push({ value: picked, label: monthLabel(Number(match[1]), Number(match[2]) - 1) });
  return out;
}

/** "Total $34.29, 1 expense" for each currency on the page. */
export function totalsText(totals: readonly Totals[]): string {
  if (!totals.length) return "Total: nothing yet";
  return `Total ${totals.map((t) => `${formatMoney(t)}, ${t.count} ${t.count === 1 ? "expense" : "expenses"}`).join("; ")}`;
}

interface Draft {
  key: string;
  file: File;
  read: ReadResult | null;
}

export function ExpensesTab({ policy, filters, setFilters }: { policy: Policy | undefined; filters: Filters; setFilters: Dispatch<SetStateAction<Filters>> }) {
  const { me } = useSession();
  const access = useExpenseAccess();
  const isAdmin = access.admin;
  const [viewing, setViewing] = useState<Expense | null>(null);
  const [showFilters, setShowFilters] = useState(false);
  const toast = useToast();
  const q = filterQuery(filters);
  const page = useLoad(() => api.get<ExpensePage>("/api/v1/expenses", { ...q, limit: 100 }), `list:${JSON.stringify(q)}`);
  const [queue, setQueue] = useState<Draft[]>([]);
  const [total, setTotal] = useState(0);
  const [editing, setEditing] = useState<Expense | "new" | null>(null);
  const [removing, setRemoving] = useState<Expense | null>(null);
  const [over, setOver] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const counter = useRef(0);

  async function take(files: File[]) {
    const refused = files.filter(oversize).map((f) => f.name);
    setMessage(refused.length ? `${refused.join(", ")} ${refused.length === 1 ? "is" : "are"} over 20 MiB and was not added. The limit is 20 MiB per receipt.` : null);
    const ok = files.filter((f) => !oversize(f));
    if (!ok.length) return;
    const prepared = await Promise.all(ok.map(prepare));
    const drafts: Draft[] = prepared.map((file) => ({ key: `d${counter.current++}`, file, read: null }));
    setTotal((n) => n + drafts.length);
    setQueue((was) => [...was, ...drafts]);
    for (const d of drafts) {
      void readFile(d.file).then((read) => setQueue((was) => was.map((x) => (x.key === d.key ? { ...x, read } : x))));
    }
  }

  const drop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setOver(false);
    void take([...event.dataTransfer.files]);
  };

  const head = queue[0];
  const next = () => {
    setQueue((was) => {
      const rest = was.slice(1);
      if (!rest.length) setTotal(0);
      return rest;
    });
  };

  async function remove(expense: Expense) {
    try {
      await api.del(`/api/v1/expenses/${expense.id}`);
      setRemoving(null);
      toast({ tone: "ok", message: `${expense.merchant || "The expense"} was deleted` });
      page.reload();
    } catch (e) {
      toast({ message: "That did not work", hint: errorText(e), tone: "error" });
    }
  }

  const items = page.data?.items ?? [];
  const totals = page.data?.totals ?? [];
  const columns: Column<Expense>[] = [
    { key: "date", header: "Date", width: 110, render: (e) => formatDate(e.spent_on) },
    { key: "merchant", header: "Merchant", render: (e) => e.merchant || "No merchant" },
    // A member sees only their own expenses, so the column would only repeat their name.
    ...(isAdmin ? [{ key: "person", header: "Person", render: (e: Expense) => <PersonName id={e.person_id} name={e.person_name} /> }] : []),
    { key: "category", header: "Category", render: (e) => e.category ?? <span className="exp-muted">No category</span> },
    { key: "amount", header: "Amount", align: "right", render: (e) => formatMoney(e) },
    {
      key: "status",
      header: "Status",
      render: (e) => (
        <>
          <span className={`exp-status--${e.status}`}>{STATUS_LABEL[e.status] ?? e.status}</span>
          {e.labels.over_limit ? <span className="exp-label exp-label--warn">Over limit</span> : null}
          {e.labels.needs_receipt ? <span className="exp-label exp-label--warn">Needs receipt</span> : null}
          {!e.labels.reimbursable ? <span className="exp-label">Not reimbursable</span> : null}
        </>
      ),
    },
    {
      key: "actions",
      header: "",
      width: 120,
      align: "right",
      render: (e) =>
        canChange(access, e) ? (
          <span className="exp-actions">
            <Button size="sm" aria-label={`Edit ${e.merchant || "expense"}`} onClick={() => setEditing(e)}>Edit</Button>
            <IconButton icon="trash" label={`Delete ${e.merchant || "expense"}`} size="sm" onClick={() => setRemoving(e)} />
          </span>
        ) : (
          <span className="exp-actions">
            <Button size="sm" aria-label={`View ${e.merchant || "expense"}`} onClick={() => setViewing(e)}>View</Button>
          </span>
        ),
    },
  ];
  const set = (patch: Partial<Filters>) => setFilters((f) => ({ ...f, ...patch }));
  const filtered = Object.values(filters).some(Boolean);
  const active = Object.values(filters).filter(Boolean).length;

  return (
    <div className="exp-page">
      {access.write ? (
      <div
        className={`exp-drop${over ? " exp-drop--over" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={drop}
        data-testid="drop-zone"
      >
        <span className="exp-drop__title exp-drop__title--pointer">Drop receipts here</span>
        <span className="exp-drop__title exp-drop__title--touch">Add receipts</span>
        <span>PDF, JPEG, PNG, WebP or HEIC, up to 20 MiB each. One expense per file.</span>
        <div className="exp-actions exp-actions--center">
          <FilePick label="Choose receipts" accept={ACCEPT} multiple onFiles={(files) => void take(files)} />
          <Button disabled={!policy} onClick={() => setEditing("new")}>Add manually</Button>
        </div>
        {message ? (
          <span className="exp-error" role="alert">
            {message}
          </span>
        ) : null}
      </div>
      ) : null}

      <Button className="exp-filters-toggle" aria-expanded={showFilters} aria-controls="exp-filters" onClick={() => setShowFilters((v) => !v)}>
        {active ? `Filters (${active})` : "Filters"}
      </Button>
      <div id="exp-filters" className={`exp-filters${showFilters ? "" : " exp-filters--closed"}`}>
        {isAdmin ? (
          <div className="ui-field">
            <span className="ui-field__label">Person</span>
            <PeoplePicker label="Filter by person" multiple={false} placeholder="Everyone" value={filters.person ? [filters.person] : []} onChange={(v) => set({ person: v[0] ?? "" })} />
          </div>
        ) : null}
        <label className="ui-field">
          <span className="ui-field__label">Category</span>
          <Select aria-label="Category" value={filters.category} options={[{ value: "", label: "All categories" }, ...(policy?.categories ?? []).map((c) => ({ value: c.name, label: c.name }))]} onChange={(category) => set({ category })} />
        </label>
        <label className="ui-field">
          <span className="ui-field__label">Status</span>
          <Select aria-label="Status" value={filters.status} options={[{ value: "", label: "All statuses" }, ...STATUSES]} onChange={(status) => set({ status })} />
        </label>
        <label className="ui-field">
          <span className="ui-field__label">Month</span>
          <Select aria-label="Month" value={filters.month} options={monthOptions(filters.month)} onChange={(month) => set({ month })} />
        </label>
      </div>

      <p className="exp-totals" data-testid="totals">
        {totalsText(totals)}
      </p>

      {page.loading && !page.data ? (
        <div className="exp-skeleton" aria-label="Loading expenses" role="status">
          <Skeleton height={36} />
          <Skeleton height={36} />
          <Skeleton height={36} />
        </div>
      ) : page.error ? (
        <EmptyState title="Could not load the expenses" body={errorText(page.error)} action={<Button onClick={page.reload}>Try again</Button>} />
      ) : (
        <Table label="Expenses" columns={columns} rows={items} rowKey={(e) => e.id} empty={
            filtered ? (
              <EmptyState
                title="No expenses match"
                body="Try other filters, or clear them to see every expense."
                action={<Button onClick={() => setFilters({ person: "", category: "", status: "", month: "" })}>Clear filters</Button>}
              />
            ) : (
              <EmptyState title="No expenses" body={access.write ? "Drop a receipt above or add one by hand." : "Expenses show here once they are added."} />
            )
          }
        />
      )}

      {head && policy ? (
        head.read ? (
          <ExpenseForm
            key={head.key}
            title={total > 1 ? `New expense, receipt ${total - queue.length + 1} of ${total}` : "New expense"}
            file={head.file}
            read={head.read}
            policy={policy}
            isAdmin={isAdmin}
            meId={me.id}
            onSaved={() => {
              page.reload();
              next();
            }}
            onClose={next}
          />
        ) : (
          <Dialog open onClose={next} title="Reading receipt">
            <p>Reading {head.file.name}</p>
            <Spinner />
          </Dialog>
        )
      ) : null}
      {editing && policy ? (
        <ExpenseForm
          key={editing === "new" ? "new" : editing.id}
          title={editing === "new" ? "Add expense" : "Edit expense"}
          expense={editing === "new" ? undefined : editing}
          policy={policy}
          isAdmin={isAdmin}
          meId={me.id}
          onSaved={() => {
            setEditing(null);
            page.reload();
          }}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {viewing && policy ? (
        <ExpenseForm
          key={`view-${viewing.id}`}
          title={viewing.merchant || "Expense"}
          expense={viewing}
          readOnly
          policy={policy}
          isAdmin={isAdmin}
          meId={me.id}
          onSaved={() => setViewing(null)}
          onClose={() => setViewing(null)}
        />
      ) : null}
      <Dialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        role="alertdialog"
        title="Delete this expense?"
        description="The expense and its receipts are removed. This cannot be undone."
        footer={
          <>
            <Button onClick={() => setRemoving(null)}>Cancel</Button>
            <Button variant="danger" onClick={() => removing && void remove(removing)}>
              Delete
            </Button>
          </>
        }
      >
        <p>{removing ? `${removing.merchant || "Expense"}, ${formatMoney(removing)}` : ""}</p>
      </Dialog>
    </div>
  );
}
