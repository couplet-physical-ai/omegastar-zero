import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, api } from "../api/client";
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

/** CRM kinds as people read them. */
const CRM_NOUNS: Record<string, string> = { companies: "company", people: "person", deals: "deal", notes: "note" };

const field = (value: unknown, key: string): string | null =>
  typeof value === "object" && value !== null ? text((value as Record<string, unknown>)[key]) : null;

/** The name a CRM record goes by: a company's or a deal's name, a person's first and last name, a note's title. */
export function crmName(record: unknown): string | null {
  const person = [field(record, "first_name"), field(record, "last_name")].filter(Boolean).join(" ");
  return field(record, "name") ?? (person || null) ?? field(record, "title");
}

/** The name an expense goes by, as the server keeps it in the audit log: who was paid, what for, or the amount. */
export function expenseName(expense: unknown): string | null {
  const amount = [field(expense, "amount"), field(expense, "currency")].filter(Boolean).join(" ");
  return field(expense, "merchant") ?? field(expense, "purpose") ?? (amount || null);
}

/** `null` when the server has no such thing any more (404); any other failure is thrown. */
async function nameOr404(path: string, name: (body: unknown) => string | null, query?: Record<string, string>): Promise<string | null> {
  try {
    return name(await api.get<unknown>(path, query)) ?? "";
  } catch (failure) {
    if (failure instanceof ApiError && failure.status === 404) return null;
    throw failure;
  }
}

let trash: Promise<Map<string, string>> | null = null;

/** Titles of the pages in the trash of every space the reader may list, asked for once per visit. */
function trashedTitles(): Promise<Map<string, string>> {
  type Trashed = { id: string; title: string };
  trash ??= api.get<{ items: (Trashed & { descendants?: Trashed[] })[] }>("/api/v1/docs/trash", { limit: "200" }).then(
    (answer) => new Map(answer.items.flatMap((item) => [item, ...(item.descendants ?? [])]).map((one) => [one.id, one.title] as const)),
    () => new Map<string, string>(),
  );
  return trash;
}

/** A Docs page's title, from the trash when it was deleted; `null` once it is gone from there too. */
async function pageTitle(id: string): Promise<string | null> {
  const live = await nameOr404(`/api/v1/docs/pages/${id}`, (page) => field(page, "title"), { format: "none", visit: "false" });
  if (live !== null) return live || "Untitled";
  const trashed = (await trashedTitles()).get(id);
  return trashed === undefined ? null : trashed.trim() || "Untitled";
}

/** What a target is: the noun for it, and how to ask the server for its name now. */
export interface TargetRef {
  noun: string;
  lookup: () => Promise<string | null>;
}

/** The ref of a target the log can name by asking its module, or `null` for any other target. */
export function targetRef(target: string): TargetRef | null {
  const at = target.lastIndexOf(":");
  if (at < 0) return null;
  const kind = target.slice(0, at);
  const id = encodeURIComponent(target.slice(at + 1));
  if (kind.startsWith("crm:")) {
    const crm = kind.slice("crm:".length);
    const noun = CRM_NOUNS[crm];
    return noun === undefined ? null : { noun, lookup: () => nameOr404(`/api/v1/crm/${crm}/${id}`, crmName) };
  }
  switch (kind) {
    case "expense":
      return { noun: "expense", lookup: () => nameOr404(`/api/v1/expenses/${id}`, expenseName) };
    case "page":
      return { noun: "page", lookup: () => pageTitle(id) };
    case "space":
      return { noun: "space", lookup: () => nameOr404(`/api/v1/docs/spaces/${id}`, (space) => field(space, "name")) };
    case "template":
      return { noun: "template", lookup: () => nameOr404(`/api/v1/docs/templates/${id}`, (made) => field(made, "name") ?? field(made, "title")) };
    case "sign.document":
      return { noun: "document", lookup: () => nameOr404(`/api/v1/sign/documents/${id}`, (doc) => field(doc, "title") ?? field(doc, "subject")) };
    default:
      return null;
  }
}

const asked = new Map<string, Promise<string | null>>();

/** A target's name now, asked once per visit; a failure other than 404 reads as "not known" without a name. */
function askName(target: string, ref: TargetRef): Promise<string | null> {
  let found = asked.get(target);
  if (found === undefined) {
    found = ref.lookup().catch(() => "");
    asked.set(target, found);
  }
  return found;
}

/** Forgets the names asked for, so a new visit to the log sees renames and deletions. */
export function forgetNames(): void {
  asked.clear();
  trash = null;
}

const capital = (phrase: string) => phrase.replace(/^./, (first) => first.toUpperCase());

/** A target with no id, such as `sign`, `expenses.policy` or `sign.nda:mutual`, in words. */
export function plainTarget(target: string): string | null {
  const nda = /^sign\.nda:(.+)$/.exec(target);
  if (nda?.[1] !== undefined) return `${capital(words(nda[1]))} NDA`;
  if (/[:/]/.test(target)) return null;
  const [module = "", ...rest] = target.split(".");
  const name = MODULE_NAMES[module];
  if (name === undefined) return null;
  const tail = rest.join(" ").replace(/\bnda\b/gi, "NDA");
  return tail ? `${name} ${words(tail)}` : name;
}

/**
 * What the change was made to, by name, never by id.
 * That is a person's or a module's name, or the name the entry kept (or another entry on the same target).
 * Else it is the name its module gives it now.
 * A target the server has lost, with no name kept, reads "Deleted page" and so on.
 * Targets of other kinds fall back to the short form of [`targetText`].
 */
function Target({ entry, names }: { entry: AuditEntry; names: Map<string, string> }) {
  const target = entry.target ?? "";
  const person = PERSON_TARGET.exec(target)?.[1] ?? null;
  const page = target.startsWith("attachment:") ? text(entry.data?.page) : null;
  const kept = dataName(entry) ?? names.get(target) ?? null;
  // What to ask a module for: the target itself, or for an attachment the page it was on.
  const asking = person !== null || kept !== null ? null : page === null ? target : `page:${page}`;
  const ref = asking === null ? null : targetRef(asking);
  const [found, setFound] = useState<{ target: string; name: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    const lookup = asking === null ? null : targetRef(asking);
    if (person !== null) void lookupPerson(person).then((one) => live && setFound({ target, name: one?.name ?? null }));
    else if (asking !== null && lookup !== null) void askName(asking, lookup).then((name) => live && setFound({ target, name }));
    return () => {
      live = false;
    };
  }, [target, person, asking]);
  if (!entry.target) return <>-</>;
  const answer = found?.target === target ? found : null;
  if (person !== null) {
    if (answer === null) return null;
    return <>{answer.name ?? kept ?? "Deleted person"}</>;
  }
  if (target.startsWith("module:")) {
    const id = target.slice("module:".length);
    return <>{MODULE_NAMES[id] ?? capital(words(id))}</>;
  }
  if (kept !== null) return <>{kept}</>;
  const plain = plainTarget(target);
  if (plain !== null) return <>{plain}</>;
  if (ref === null) return <>{targetText(target)}</>;
  if (answer === null) return null;
  const said = answer.name === null ? `Deleted ${ref.noun}` : answer.name || capital(ref.noun);
  return <>{page === null ? said : `Attachment on ${said === "Deleted page" ? "a deleted page" : said}`}</>;
}

export function AuditLog() {
  // Each visit asks again, so renames and deletions since the last one show.
  useState(forgetNames);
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
