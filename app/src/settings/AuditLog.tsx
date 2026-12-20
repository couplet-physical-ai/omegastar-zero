import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "../api/client";
import { formatDateTime } from "../modules/drive/format";
import { modules } from "../modules/registry";
import { Button, type Column, EmptyState, Field, GroupHeader, Input, Sheet, Spinner, Table, Toolbar, lookupPerson } from "../ui";
import "./audit.css";

export interface AuditEntry {
  id: string;
  at: string;
  actor_kind: string;
  actor_id: string | null;
  action: string;
  target: string | null;
  data: Record<string, unknown> | null;
}

interface AuditPage {
  items: AuditEntry[];
  next_cursor: string | null;
}

export interface AuditFilters {
  module: string;
  action: string;
  actor: string;
  from: string;
  to: string;
}

const EMPTY: AuditFilters = { module: "", action: "", actor: "", from: "", to: "" };
const LIMIT = 50;

/** A date input's day as the RFC 3339 time it starts or ends at, local time. */
const day = (value: string, end: boolean) => (value ? new Date(`${value}T${end ? "23:59:59.999" : "00:00:00"}`).toISOString() : undefined);

/** The query for one page: blank filters are left out; dates cover whole local days. */
export function auditQuery(filters: AuditFilters, cursor: string | null) {
  return {
    module: filters.module.trim() || undefined,
    action: filters.action.trim() || undefined,
    actor: filters.actor.trim() || undefined,
    from: day(filters.from, false),
    to: day(filters.to, true),
    limit: LIMIT,
    cursor: cursor ?? undefined,
  };
}

const outcome = (entry: AuditEntry): string => {
  const value = entry.data?.outcome;
  return typeof value === "string" && value ? value : "-";
};

/** Actor kinds that are the person themselves; other kinds act for the person in `actor_id`, such as their API key. */
const PERSON_KINDS = new Set(["user", "person"]);

const KIND_LABELS: Record<string, string> = {
  api_key: "API key",
  agent: "Agent",
  system: "System",
  setup: "Setup",
  local_root: "Server administrator",
  anonymous: "Anonymous",
};

/** An actor kind as people read it. */
const kindLabel = (kind: string) => KIND_LABELS[kind] ?? kind;

/**
 * Who made the change, by name: "Ada Example", or "Ada Example (API key)" for a key or an agent acting for her.
 * The ids stay in the entry's sheet, under Actor id.
 */
function Who({ entry }: { entry: AuditEntry }) {
  const person = entry.actor_id;
  const [found, setFound] = useState<{ id: string; name: string | null } | null>(null);
  useEffect(() => {
    if (!person) return;
    let live = true;
    void lookupPerson(person).then((ref) => live && setFound({ id: person, name: ref?.name ?? null }));
    return () => {
      live = false;
    };
  }, [person]);
  const self = PERSON_KINDS.has(entry.actor_kind);
  if (!person) return <>{kindLabel(entry.actor_kind)}</>;
  const known = found?.id === person ? found : null;
  if (known === null) return <>{self ? "" : kindLabel(entry.actor_kind)}</>;
  const name = known.name ?? "Unknown person";
  return <>{self ? name : `${name} (${kindLabel(entry.actor_kind)})`}</>;
}

/** Names of modules and actions that their ids do not say well. */
const MODULE_NAMES: Record<string, string> = {
  ...Object.fromEntries(modules.map((module) => [module.id, module.name])),
  modules: "Modules",
  setup: "Setup",
  platform: "Builder",
  services: "Service modules",
  server: "Server",
  x: "Config API",
};

/** Words from an id: `room_delete` reads "room delete". */
const words = (id: string) => id.replace(/[._:-]+/g, " ").trim();

/** The verbs actions end with, as people read them done. */
const DONE: Record<string, string> = {
  add: "added",
  approve: "approved",
  archive: "archived",
  create: "created",
  delete: "deleted",
  deny: "denied",
  disable: "turned off",
  enable: "turned on",
  put: "saved",
  grant: "granted",
  install: "installed",
  move: "moved",
  purge: "purged",
  remove: "removed",
  rename: "renamed",
  restore: "restored",
  revoke: "revoked",
  send: "sent",
  set: "set",
  share: "shared",
  update: "updated",
  upload: "uploaded",
};

/**
 * "crm.companies.delete" reads "CRM: companies deleted", "meet.room_delete" "Meetings: room deleted".
 * The code itself stays in the entry's sheet and in the filter.
 */
export function actionText(action: string): string {
  const at = action.indexOf(".");
  const module = at < 0 ? "" : action.slice(0, at);
  const parts = words(at < 0 ? action : action.slice(at + 1)).split(" ");
  const verb = parts.at(-1) ?? "";
  const what = DONE[verb] === undefined ? parts.join(" ") : [...parts.slice(0, -1), DONE[verb]].join(" ");
  if (module === "") return what;
  // A module the app does not list, such as one since removed, reads with a capital: "Inventory".
  const name = MODULE_NAMES[module] ?? words(module).replace(/^./, (first) => first.toUpperCase());
  return `${name}: ${what}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An id as the table shows it: a UUID's first block, a long id such as Drive's `a$b!c` cut to 8 characters. */
const shortId = (id: string) => (UUID.test(id) ? id.slice(0, 8) : id.length > 16 ? `${id.slice(0, 8)}…` : id);

/**
 * "crm:companies:01a2925f-…" reads "crm companies 01a2925f", and so does "x/links/01a2925f-…" with slashes.
 * The full target stays in the entry's sheet.
 */
export function targetText(target: string | null): string {
  if (!target) return "-";
  const at = Math.max(target.lastIndexOf(":"), target.lastIndexOf("/"));
  if (at < 0) return target;
  return `${target.slice(0, at).replace(/[:/_]+/g, " ").trim()} ${shortId(target.slice(at + 1))}`;
}

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

/**
 * The name an entry's data gives its target, such as a connection's name, a room's slug or a new person's email.
 * A connection's request or grant goes by the connection it is for.
 */
export function dataName(entry: AuditEntry): string | null {
  const data = entry.data ?? {};
  const record = typeof data.record === "object" && data.record !== null ? (data.record as Record<string, unknown>) : {};
  return text(data.name) ?? text(data.title) ?? text(data.slug) ?? text(data.email) ?? text(record.title) ?? text(record.name) ?? text(data.connection);
}

/** Names the loaded entries give their targets, so an entry without one, such as a deletion, borrows it. */
export function learnedNames(entries: readonly AuditEntry[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const entry of entries) {
    const name = dataName(entry);
    if (entry.target && name && !names.has(entry.target)) names.set(entry.target, name);
  }
  return names;
}

/** Targets that name a person by id. */
const PERSON_TARGET = /^(?:person|user):(.+)$/;

/**
 * What the change was made to, by name when one is known: a person's name, a module's name ("module:platform"
 * reads "Builder"), or the name an entry gave the target. Otherwise the short form of [`targetText`].
 */
function Target({ entry, names }: { entry: AuditEntry; names: Map<string, string> }) {
  const person = PERSON_TARGET.exec(entry.target ?? "")?.[1] ?? null;
  const [found, setFound] = useState<{ id: string; name: string | null } | null>(null);
  useEffect(() => {
    if (!person) return;
    let live = true;
    void lookupPerson(person).then((ref) => live && setFound({ id: person, name: ref?.name ?? null }));
    return () => {
      live = false;
    };
  }, [person]);
  const target = entry.target;
  if (!target) return <>-</>;
  const known = person !== null && found?.id === person ? found.name : null;
  if (known) return <>{known}</>;
  if (target.startsWith("module:")) {
    const id = target.slice("module:".length);
    return <>{MODULE_NAMES[id] ?? words(id).replace(/^./, (first) => first.toUpperCase())}</>;
  }
  return <>{dataName(entry) ?? names.get(target) ?? targetText(target)}</>;
}

export function AuditLog() {
  const [filters, setFilters] = useState<AuditFilters>(EMPTY);
  const [items, setItems] = useState<AuditEntry[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [open, setOpen] = useState<AuditEntry | null>(null);
  // The first page loads at once; later filter changes wait for typing to pause.
  const typed = useRef(false);

  useEffect(() => {
    let live = true;
    const wait = typed.current ? 200 : 0;
    typed.current = true;
    const timer = setTimeout(() => {
      api.get<AuditPage>("/api/v1/audit", auditQuery(filters, null)).then(
        (page) => {
          if (!live) return;
          setItems(page.items);
          setNext(page.next_cursor);
          setError(null);
        },
        (failure: unknown) => live && setError(failure instanceof Error ? failure.message : "Could not load the audit log."),
      );
    }, wait);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [filters]);

  const loadMore = useCallback(async () => {
    if (!next) return;
    setLoadingMore(true);
    try {
      const page = await api.get<AuditPage>("/api/v1/audit", auditQuery(filters, next));
      setItems((current) => [...(current ?? []), ...page.items]);
      setNext(page.next_cursor);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not load more entries.");
    } finally {
      setLoadingMore(false);
    }
  }, [filters, next]);

  const names = useMemo(() => learnedNames(items ?? []), [items]);
  const columns = useMemo<readonly Column<AuditEntry>[]>(
    () => [
      { key: "at", header: "Time", render: (entry) => formatDateTime(entry.at) },
      { key: "who", header: "Who", render: (entry) => <Who entry={entry} /> },
      { key: "action", header: "Action", render: (entry) => actionText(entry.action) },
      { key: "target", header: "Target", render: (entry) => <Target entry={entry} names={names} /> },
      { key: "result", header: "Result", render: outcome },
    ],
    [names],
  );

  const set = (key: keyof AuditFilters) => (event: { currentTarget: { value: string } }) => {
    const value = event.currentTarget.value;
    setFilters((current) => ({ ...current, [key]: value }));
  };

  return (
    <div className="audit-log">
      <GroupHeader label="Audit log" />
      <Toolbar className="audit-log__filters">
        <Field label="Module">
          <Input name="module" value={filters.module} onChange={set("module")} placeholder="people" />
        </Field>
        <Field label="Action">
          <Input name="action" value={filters.action} onChange={set("action")} placeholder="people.update" />
        </Field>
        <Field label="Who">
          <Input name="actor" value={filters.actor} onChange={set("actor")} placeholder="Person or key id" />
        </Field>
        <Field label="From">
          <Input name="from" type="date" value={filters.from} onChange={set("from")} />
        </Field>
        <Field label="To">
          <Input name="to" type="date" value={filters.to} onChange={set("to")} />
        </Field>
      </Toolbar>
      {error ? <p role="alert">{error}</p> : null}
      {items === null ? (
        error ? null : <Spinner />
      ) : (
        <Table
          label="Audit log"
          columns={columns}
          rows={items}
          rowKey={(entry) => entry.id}
          onRowClick={setOpen}
          empty={
            <EmptyState
              icon="search"
              title="No entries match"
              body="The audit log records every change people, agents and API keys make: who acted, what they did, on what, and when."
            />
          }
        />
      )}
      {next ? (
        <Toolbar>
          <Button onClick={() => void loadMore()} disabled={loadingMore}>
            {loadingMore ? "Loading" : "Load more"}
          </Button>
        </Toolbar>
      ) : null}
      <Sheet open={open !== null} onClose={() => setOpen(null)} title="Audit entry">
        {open ? (
          <dl className="settings__facts audit-log__entry">
            <dt>Time</dt>
            <dd>{formatDateTime(open.at)}</dd>
            <dt>Who</dt>
            <dd>
              <Who entry={open} />
            </dd>
            <dt>Kind</dt>
            <dd>{open.actor_kind}</dd>
            <dt>Actor id</dt>
            <dd>{open.actor_id ?? "-"}</dd>
            <dt>Action</dt>
            <dd>{open.action}</dd>
            <dt>Target</dt>
            <dd>{open.target ?? "-"}</dd>
            <dt>Result</dt>
            <dd>{outcome(open)}</dd>
            <dt>Entry id</dt>
            <dd>{open.id}</dd>
            <dt>Data</dt>
            <dd>
              <pre className="audit-log__data">{JSON.stringify(open.data ?? {}, null, 2)}</pre>
            </dd>
          </dl>
        ) : null}
      </Sheet>
    </div>
  );
}
