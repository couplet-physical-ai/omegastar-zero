import { useCallback, useMemo, useState } from "react";

import { ApiError } from "../../api/client";
import { Button, Drawer, EmptyState, Input, SearchField, Select, Spinner, Table, Toolbar, useToast, type Column } from "../../ui";
import { batch, createRecord, deleteRecord, listRecords, updateRecord } from "../api";
import { fieldLabel, formatCell } from "../fields";
import { type Filter, type Sort, DEFAULT_LIMIT, filterFields, nextSort, sortRows } from "../query";
import type { ApiRecord, Collection, FieldSchema } from "../types";
import { useAsync } from "../useAsync";
import { RecordForm } from "./RecordForm";

export interface RecordTableProps {
  slug: string;
  name: string;
  collection: Collection;
  /** Columns, in order; default the first six fields. */
  columns?: readonly string[];
  /** Fields the create/edit form shows; default all. */
  formFields?: readonly string[];
  pageSize?: number;
  create?: boolean;
  edit?: boolean;
  remove?: boolean;
  /** Called after any write, e.g. so a page's other views reload. */
  onChange?: () => void;
}

const errorText = (e: unknown) => (e instanceof ApiError ? [e.message, e.hint].filter(Boolean).join(" — ") : String(e));

function FilterControl({ name, f, value, onChange }: { name: string; f: FieldSchema; value: Filter | undefined; onChange: (next: Filter | null) => void }) {
  const label = fieldLabel(name, f);
  const current = value?.op === "is_null" ? "\u0000" : (value?.value ?? "");
  const pick = (v: string) => onChange(v === "" ? null : v === "\u0000" ? { field: name, op: "is_null" } : { field: name, op: "eq", value: v });
  if (f.type === "enum" || f.type === "boolean") {
    const values = f.type === "boolean" ? [{ value: "true", label: "Yes" }, { value: "false", label: "No" }] : (f.values ?? []).map((v) => ({ value: v, label: v }));
    return (
      <Select
        aria-label={label}
        value={current}
        onChange={pick}
        options={[{ value: "", label: `${label}: any` }, ...values.map((v) => ({ value: v.value, label: `${label}: ${v.label}` })), { value: "\u0000", label: `${label}: empty` }]}
      />
    );
  }
  return <Input aria-label={label} placeholder={label} value={value?.op === "eq" ? (value.value ?? "") : ""} onChange={(e) => pick(e.target.value)} className="pf-filter-input" />;
}

/** A records browser for one collection: filters, search, sort, paging, create/edit in a drawer, batch delete. */
export function RecordTable({ slug, name, collection, columns, formFields, pageSize = DEFAULT_LIMIT, create = true, edit = true, remove = true, onChange }: RecordTableProps) {
  const toast = useToast();
  const [filters, setFilters] = useState<Filter[]>([]);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<Sort | null>(null);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [editing, setEditing] = useState<ApiRecord | "new" | null>(null);
  const [busy, setBusy] = useState(false);
  const cursor = cursors[cursors.length - 1] ?? null;
  const state = useMemo(() => ({ filters, q, sort, limit: pageSize, cursor }), [filters, q, sort, pageSize, cursor]);
  const key = JSON.stringify([slug, name, state]);
  const load = useCallback(() => listRecords(slug, name, collection, state), [slug, name, collection, state]);
  const page = useAsync(key, load);
  const rows = useMemo(() => sortRows(page.data?.items ?? [], sort), [page.data, sort]);
  const noDelete = collection.rules?.no_delete === true || collection.rules?.append_only === true;
  const canDelete = remove && !noDelete;
  const canEdit = edit && collection.rules?.append_only !== true;
  const cols = (columns && columns.length > 0 ? columns : Object.keys(collection.fields).slice(0, 6)).filter((c) => c in collection.fields);
  const restart = <T,>(apply: (v: T) => void) => (v: T) => {
    apply(v);
    setCursors([null]);
    setSelected(new Set());
  };
  const changed = () => {
    page.refresh();
    onChange?.();
  };
  const setFilter = restart((next: { field: string; filter: Filter | null }) =>
    setFilters((all) => [...all.filter((f) => f.field !== next.field), ...(next.filter ? [next.filter] : [])]),
  );
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  };
  const deleteSelected = async () => {
    const ids = [...selected];
    setBusy(true);
    try {
      if (ids.length === 1 && ids[0]) await deleteRecord(slug, name, ids[0]);
      else await batch(slug, ids.map((id) => ({ op: "delete" as const, collection: name, id })));
      toast({ message: `Deleted ${ids.length} ${ids.length === 1 ? "record" : "records"}`, tone: "ok" });
      setSelected(new Set());
      changed();
    } catch (e) {
      toast({ message: "Could not delete", hint: errorText(e), tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  const header = (field: string) => {
    const dir = sort?.field === field ? sort.dir : null;
    return (
      <button type="button" className="pf-sort" onClick={() => restart(setSort)(nextSort(sort, field))} aria-sort={dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none"}>
        {fieldLabel(field, collection.fields[field])}
        <span className="pf-sort__glyph" aria-hidden="true">
          {dir === "asc" ? "↑" : dir === "desc" ? "↓" : ""}
        </span>
      </button>
    );
  };
  const tableColumns: Column<ApiRecord>[] = [
    ...(canDelete
      ? [
          {
            key: "_select",
            width: 32,
            header: (
              <input
                type="checkbox"
                aria-label="Select all"
                checked={rows.length > 0 && rows.every((r) => selected.has(r.id))}
                onChange={(e) => setSelected(e.target.checked ? new Set(rows.map((r) => r.id)) : new Set())}
              />
            ),
            render: (r: ApiRecord) => (
              <input type="checkbox" aria-label={`Select ${r.id}`} checked={selected.has(r.id)} onClick={(e) => e.stopPropagation()} onChange={() => toggle(r.id)} />
            ),
          },
        ]
      : []),
    ...cols.map((c) => ({
      key: c,
      header: header(c),
      align: collection.fields[c]?.type === "integer" || collection.fields[c]?.type === "number" ? ("right" as const) : undefined,
      render: (r: ApiRecord) => <span className="pf-cell">{formatCell(collection.fields[c], r[c])}</span>,
    })),
  ];
  const fieldsForFilter = filterFields(collection);
  return (
    <div className="pf-records">
      <Toolbar>
        {(collection.search ?? []).length > 0 ? <SearchField value={q} onChange={restart(setQ)} placeholder={`Search ${collection.title || name}`} /> : null}
        {fieldsForFilter.map((f) => {
          const schema = collection.fields[f];
          return schema ? (
            <FilterControl key={f} name={f} f={schema} value={filters.find((x) => x.field === f)} onChange={(filter) => setFilter({ field: f, filter })} />
          ) : null;
        })}
        <Toolbar.Spacer />
        {canDelete && selected.size > 0 ? (
          <Button variant="danger" icon="trash" busy={busy} onClick={deleteSelected}>
            Delete {selected.size}
          </Button>
        ) : null}
        {create ? (
          <Button variant="primary" icon="plus" onClick={() => setEditing("new")}>
            New
          </Button>
        ) : null}
      </Toolbar>
      {page.error ? (
        <EmptyState title="Could not load records" body={errorText(page.error)} action={<Button onClick={page.refresh}>Try again</Button>} />
      ) : page.loading && !page.data ? (
        <div className="pf-loading">
          <Spinner />
        </div>
      ) : (
        <Table
          label={collection.title || name}
          columns={tableColumns}
          rows={rows}
          rowKey={(r) => r.id}
          onRowClick={canEdit ? (r) => setEditing(r) : undefined}
          empty={<EmptyState icon="database" title="No records" body={filters.length > 0 || q ? "Nothing matches these filters." : "Create the first one."} />}
        />
      )}
      <div className="pf-pager">
        <span className="pf-muted">
          {rows.length > 0 ? `Page ${cursors.length} · ${rows.length} ${rows.length === 1 ? "record" : "records"}` : ""}
        </span>
        <Button size="sm" icon="arrowLeft" disabled={cursors.length <= 1} onClick={() => setCursors(cursors.slice(0, -1))}>
          Previous
        </Button>
        <Button
          size="sm"
          disabled={!page.data?.next_cursor}
          onClick={() => {
            const next = page.data?.next_cursor;
            if (next) setCursors([...cursors, next]);
          }}
        >
          Next
        </Button>
      </div>
      <Drawer open={editing !== null} onClose={() => setEditing(null)} title={editing === "new" ? `New ${collection.title || name}` : "Edit record"}>
        {editing !== null ? (
          <>
            <RecordForm
              key={editing === "new" ? "new" : editing.id}
              collection={collection}
              record={editing === "new" ? null : editing}
              fields={formFields}
              onCancel={() => setEditing(null)}
              onSubmit={async (values, mode) => {
                if (mode === "create") await createRecord(slug, name, values);
                else if (editing !== "new") await updateRecord(slug, name, editing.id, values);
                toast({ message: mode === "create" ? "Created" : "Saved", tone: "ok" });
                setEditing(null);
                changed();
              }}
            />
            {editing !== "new" ? <p className="pf-muted pf-mono pf-small">{editing.id}</p> : null}
          </>
        ) : null}
      </Drawer>
    </div>
  );
}
