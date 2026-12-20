import { useCallback, useMemo, useState } from "react";

import { ApiError } from "../../api/client";
import { PersonChip } from "../../shared/people";
import { Button, Drawer, EmptyState, IconButton, Input, SearchField, Select, Spinner, Table, Toolbar, useToast, type Column } from "../../ui";
import { batch, createRecord, deleteRecord, listRecords, updateRecord } from "../api";
import { fieldLabel, formatCell } from "../fields";
import { type Filter, type Sort, DEFAULT_LIMIT, META_FIELDS, OP_LABELS, defaultColumns, filterFields, nextSort, opsFor, searchable } from "../query";
import type { ApiRecord, ApiSpec, FieldType, QueryOp } from "../types";
import { useAsync } from "../useAsync";
import { RecordForm } from "./RecordForm";

export interface RecordTableProps {
  slug: string;
  spec: ApiSpec;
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

/** The choices of the phone's sort menu: the server's order, then each column up and down. */
export function sortOptions(spec: ApiSpec, cols: readonly string[]): { value: string; label: string }[] {
  return [
    { value: "", label: "Default order" },
    ...cols.flatMap((c) => {
      const label = fieldLabel(c, spec.fields[c]);
      return [
        { value: `${c}:asc`, label: `${label}, ascending` },
        { value: `${c}:desc`, label: `${label}, descending` },
      ];
    }),
  ];
}

/** The sort a choice of the phone's sort menu names, or null for the server's order. */
export function sortFrom(value: string): Sort | null {
  const at = value.lastIndexOf(":");
  if (at <= 0) return null;
  const dir = value.slice(at + 1);
  return dir === "asc" || dir === "desc" ? { field: value.slice(0, at), dir } : null;
}

function FilterRow({ spec, filter, onChange, onRemove }: { spec: ApiSpec; filter: Filter; onChange: (f: Filter) => void; onRemove: () => void }) {
  const fields = filterFields(spec);
  const type: FieldType = spec.fields[filter.field]?.type ?? META_FIELDS[filter.field] ?? "string";
  const ops = opsFor(type);
  const f = spec.fields[filter.field];
  const needsValue = filter.op !== "is_null" && filter.op !== "not_null";
  const choices = type === "boolean" ? ["true", "false"] : type === "enum" && filter.op !== "in" ? (f?.values ?? []) : null;
  return (
    <div className="pf-filter" role="group" aria-label="Filter">
      <Select
        aria-label="Field"
        value={filter.field}
        onChange={(field) => {
          const t = spec.fields[field]?.type ?? META_FIELDS[field] ?? "string";
          onChange({ field, op: opsFor(t).includes(filter.op) ? filter.op : "eq", value: "" });
        }}
        options={fields.map((x) => ({ value: x, label: fieldLabel(x, spec.fields[x]) }))}
      />
      <Select aria-label="Operator" value={filter.op} onChange={(op) => onChange({ ...filter, op: op as QueryOp })} options={ops.map((o) => ({ value: o, label: OP_LABELS[o] }))} />
      {needsValue ? (
        choices ? (
          <Select aria-label="Value" value={filter.value ?? ""} onChange={(value) => onChange({ ...filter, value })} options={[{ value: "", label: "—" }, ...choices.map((c) => ({ value: c, label: type === "boolean" ? (c === "true" ? "Yes" : "No") : c }))]} />
        ) : (
          <Input
            aria-label="Value"
            className="pf-filter-input"
            type={type === "integer" || type === "number" ? "number" : type === "date" ? "date" : "text"}
            placeholder={filter.op === "in" ? "a, b, c" : "value"}
            value={filter.value ?? ""}
            onChange={(e) => onChange({ ...filter, value: e.target.value })}
          />
        )
      ) : null}
      <IconButton icon="close" size="sm" label="Remove filter" onClick={onRemove} />
    </div>
  );
}

/** A records browser for one collection: filters, search, sort, paging, create/edit in a drawer, batch delete. */
export function RecordTable({ slug, spec, columns, formFields, pageSize = DEFAULT_LIMIT, create = true, edit = true, remove = true, onChange }: RecordTableProps) {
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
  const key = JSON.stringify([slug, spec, state]);
  const load = useCallback(() => listRecords(slug, spec, state), [slug, spec, state]);
  const page = useAsync(key, load);
  const rows = page.data?.items ?? [];
  const noDelete = spec.rules?.no_delete === true || spec.rules?.append_only === true;
  const canDelete = remove && !noDelete;
  const canEdit = edit && spec.rules?.append_only !== true;
  const cols = (columns && columns.length > 0 ? columns : defaultColumns(spec)).filter((c) => c in spec.fields);
  const restart = <T,>(apply: (v: T) => void) => (v: T) => {
    apply(v);
    setCursors([null]);
    setSelected(new Set());
  };
  const changed = () => {
    page.refresh();
    onChange?.();
  };
  const setFilter = restart((next: { at: number; filter: Filter | null }) =>
    setFilters((all) => (next.filter ? all.map((f, i) => (i === next.at && next.filter ? next.filter : f)) : all.filter((_, i) => i !== next.at))),
  );
  const addFilter = restart(() => {
    const first = filterFields(spec)[0];
    if (first) setFilters((all) => [...all, { field: first, op: "eq", value: "" }]);
  });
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
      if (ids.length === 1 && ids[0]) await deleteRecord(slug, ids[0]);
      else await batch(slug, ids.map((id) => ({ op: "delete" as const, id })));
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
        {fieldLabel(field, spec.fields[field])}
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
            compact: true,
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
      label: fieldLabel(c, spec.fields[c]),
      align: spec.fields[c]?.type === "integer" || spec.fields[c]?.type === "number" ? ("right" as const) : undefined,
      render: (r: ApiRecord) =>
        spec.fields[c]?.type === "person" && typeof r[c] === "string" && r[c] ? (
          <PersonChip id={r[c]} />
        ) : (
          <span className="pf-cell">{formatCell(spec.fields[c], r[c])}</span>
        ),
    })),
  ];
  return (
    <div className="pf-records">
      <Toolbar>
        {searchable(spec) ? <SearchField value={q} onChange={restart(setQ)} placeholder={`Search ${spec.title || slug}`} /> : null}
        <Button size="sm" variant="ghost" icon="plus" onClick={() => addFilter(undefined)}>
          Filter
        </Button>
        {cols.length > 0 ? (
          // Phones show the rows as cards without column headers, so sorting moves into this menu there (platform.css).
          <Select
            aria-label="Sort by"
            className="pf-sort-select"
            value={sort ? `${sort.field}:${sort.dir}` : ""}
            onChange={(value) => restart(setSort)(sortFrom(value))}
            options={sortOptions(spec, cols)}
          />
        ) : null}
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
      {filters.length > 0 ? (
        <div className="pf-filters">
          {filters.map((f, i) => (
            <FilterRow key={i} spec={spec} filter={f} onChange={(filter) => setFilter({ at: i, filter })} onRemove={() => setFilter({ at: i, filter: null })} />
          ))}
        </div>
      ) : null}
      {page.error ? (
        <EmptyState title="Could not load records" body={errorText(page.error)} action={<Button onClick={page.refresh}>Try again</Button>} />
      ) : page.loading && !page.data ? (
        <div className="pf-loading">
          <Spinner />
        </div>
      ) : (
        <Table
          label={spec.title || slug}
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
      <Drawer open={editing !== null} onClose={() => setEditing(null)} title={editing === "new" ? `New ${spec.title || slug} record` : "Edit record"}>
        {editing !== null ? (
          <>
            <RecordForm
              key={editing === "new" ? "new" : editing.id}
              slug={slug}
              collection={spec}
              record={editing === "new" ? null : editing}
              fields={formFields}
              onCancel={() => setEditing(null)}
              onSubmit={async (values, mode) => {
                if (mode === "create") await createRecord(slug, values);
                else if (editing !== "new") await updateRecord(slug, editing.id, values);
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
