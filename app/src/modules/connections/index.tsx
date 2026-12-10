import { useCallback, useEffect, useReducer, useState, type FormEvent } from "react";

import { ApiError, api } from "../../api/client";
import { haptic } from "../../mobile/native";
import {
  Button,
  Dialog,
  EmptyState,
  Field,
  Input,
  PageHeader,
  Spinner,
  StatusDot,
  Table,
  Tabs,
  Textarea,
  useToast,
  type Column,
  type Tab,
} from "../../ui";
import { GroupPicker, PeoplePicker, PersonChip, shortId, type GroupRef } from "./people";
import { initialRequestDialogState, requestDialogReducer, type AccessLevel } from "./state";
import "./connections.css";

type AuthKind = "bearer" | "header" | "basic" | "query" | "none";
type TargetKind = "person" | "group";
type Section = "catalogue" | "approvals" | "grants" | "calls";

const SECTIONS: readonly Section[] = ["catalogue", "approvals", "grants", "calls"];

/** The section a link asks for with `?section=`, such as a request notification's link to Requests. */
export function linkedSection(search: string): Section | null {
  const wanted = new URLSearchParams(search).get("section");
  return SECTIONS.find((section) => section === wanted) ?? null;
}

interface Connection {
  id: string;
  name: string;
  slug: string;
  description: string;
  base_url: string;
  auth_kind: AuthKind;
  auth_parameter: string | null;
  secret_set: boolean;
  my_access: AccessLevel | null;
}

interface Items<T> {
  items: T[];
  next_cursor: string | null;
}

interface Catalogue {
  items: Connection[];
  can_admin: boolean;
}

interface RequestRow {
  id: string;
  requester: string;
  connection_id: string;
  connection_slug: string;
  level: AccessLevel;
  reason: string;
  status: "pending" | "approved" | "denied";
  created_at: string;
  can_decide: boolean;
}

interface GrantRow {
  id: string;
  connection_slug: string;
  target_kind: TargetKind;
  target_id: string;
  level: AccessLevel;
  expires_at: string | null;
  revoked_at: string | null;
  can_revoke: boolean;
}

interface CallRow {
  actor_id: string;
  connection_slug: string;
  method: string;
  path: string;
  status: number;
  duration_ms: number;
  created_at: string;
}

interface ConnectionForm {
  name: string;
  slug: string;
  description: string;
  base_url: string;
  auth_kind: AuthKind;
  auth_parameter: string;
  secret: string;
  people: string[];
  groups: string[];
}

const blankConnection: ConnectionForm = {
  name: "",
  slug: "",
  description: "",
  base_url: "",
  auth_kind: "bearer",
  auth_parameter: "",
  secret: "",
  people: [],
  groups: [],
};

const root = "/api/v1/connections";
const accessLevels: { id: AccessLevel; label: string; detail: string }[] = [
  { id: "read", label: "Read", detail: "GET and HEAD requests" },
  { id: "write", label: "Write", detail: "All HTTP methods" },
];
const authKinds: { id: AuthKind; label: string }[] = [
  { id: "bearer", label: "Bearer" },
  { id: "header", label: "Header" },
  { id: "basic", label: "Basic" },
  { id: "query", label: "Query parameter" },
  { id: "none", label: "None" },
];

export default function ConnectionsPage() {
  const toast = useToast();
  const [catalogue, setCatalogue] = useState<Catalogue>({ items: [], can_admin: false });
  const [requests, setRequests] = useState<RequestRow[]>([]);
  const [grants, setGrants] = useState<GrantRow[]>([]);
  const [calls, setCalls] = useState<CallRow[]>([]);
  const [groups, setGroups] = useState<GroupRef[]>([]);
  const [section, setSection] = useState<Section>(() => linkedSection(window.location.search) ?? "catalogue");
  useEffect(() => {
    const follow = () => {
      const linked = linkedSection(window.location.search);
      if (linked) setSection(linked);
    };
    window.addEventListener("popstate", follow);
    return () => window.removeEventListener("popstate", follow);
  }, []);
  const [requestDialog, dispatchRequest] = useReducer(requestDialogReducer, initialRequestDialogState);
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState<ConnectionForm>(blankConnection);
  const [formOpen, setFormOpen] = useState(false);
  const [deleting, setDeleting] = useState<Connection | null>(null);
  const [loading, setLoading] = useState(true);
  const [requestBusy, setRequestBusy] = useState(false);
  const [formBusy, setFormBusy] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);

  const reportError = useCallback((failure: unknown) => {
    const message = failure instanceof Error ? failure.message : "The request failed";
    const hint = failure instanceof ApiError ? failure.hint : "";
    setNotice({ text: message, error: true });
    toast({ message, hint: hint || undefined, tone: "error" });
  }, [toast]);

  const refresh = useCallback(async () => {
    try {
      const next = await api.get<Catalogue>(root);
      const none: Items<never> = { items: [], next_cursor: null };
      const [nextRequests, nextGrants, nextCalls, nextGroups] = await Promise.all([
        api.get<Items<RequestRow>>(`${root}/requests`, { status: "pending" }),
        api.get<Items<GrantRow>>(`${root}/grants`),
        next.can_admin ? api.get<Items<CallRow>>(`${root}/call-log`) : Promise.resolve(none),
        next.can_admin ? api.get<Items<GroupRef>>("/api/v1/access/groups").catch(() => none) : Promise.resolve(none),
      ]);
      setCatalogue(next);
      setRequests(nextRequests.items);
      setGrants(nextGrants.items);
      setCalls(nextCalls.items);
      setGroups(nextGroups.items);
      setNotice(null);
    } catch (failure) {
      reportError(failure);
    } finally {
      setLoading(false);
    }
  }, [reportError]);

  useEffect(() => {
    void Promise.resolve().then(refresh);
  }, [refresh]);

  function patchForm(patch: Partial<ConnectionForm>) {
    setForm((current) => ({ ...current, ...patch }));
  }

  async function submitRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!requestDialog.slug) return;
    setRequestBusy(true);
    try {
      await api.post(`${root}/requests`, {
        connection_slug: requestDialog.slug,
        level: requestDialog.level,
        reason: requestDialog.reason,
      });
      dispatchRequest({ type: "close" });
      toast({ message: "Access request sent", tone: "ok" });
      await refresh();
    } catch (failure) {
      reportError(failure);
    } finally {
      setRequestBusy(false);
    }
  }

  function openCreate() {
    setEditing(null);
    setForm(blankConnection);
    setFormOpen(true);
  }

  async function openEdit(connection: Connection) {
    try {
      const approvers = (await api.get<Items<{ target_kind: TargetKind; target_id: string }>>(
        `${root}/${encodeURIComponent(connection.slug)}/approvers`,
      )).items;
      setEditing(connection.slug);
      setForm({
        name: connection.name,
        slug: connection.slug,
        description: connection.description,
        base_url: connection.base_url,
        auth_kind: connection.auth_kind,
        auth_parameter: connection.auth_parameter ?? "",
        secret: "",
        people: approvers.filter((item) => item.target_kind === "person").map((item) => item.target_id),
        groups: approvers.filter((item) => item.target_kind === "group").map((item) => item.target_id),
      });
      setFormOpen(true);
    } catch (failure) {
      reportError(failure);
    }
  }

  async function submitConnection(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormBusy(true);
    const input = {
      name: form.name.trim(),
      slug: form.slug.trim(),
      description: form.description,
      base_url: form.base_url.trim(),
      auth_kind: form.auth_kind,
      auth_parameter: form.auth_parameter.trim() || null,
    };
    try {
      const connection = editing
        ? await api.put<Connection>(`${root}/${encodeURIComponent(editing)}`, input)
        : await api.post<Connection>(root, input);
      const path = `${root}/${encodeURIComponent(connection.slug)}`;
      if (form.secret.trim()) {
        await api.put(`${path}/secret`, { secret: form.secret });
      }
      await api.put(`${path}/approvers`, { people: form.people, groups: form.groups });
      setFormOpen(false);
      toast({ message: editing ? "Connection updated" : "Connection created", tone: "ok" });
      await refresh();
    } catch (failure) {
      reportError(failure);
    } finally {
      setFormBusy(false);
    }
  }

  async function decide(request: RequestRow, decision: "approve" | "deny") {
    try {
      if (decision === "approve") {
        await api.post(`${root}/requests/${request.id}/approve`, {});
      } else {
        await api.post(`${root}/requests/${request.id}/deny`, {});
      }
      haptic(decision === "approve" ? "success" : "warning");
      toast({ message: decision === "approve" ? "Request approved" : "Request denied", tone: "ok" });
      await refresh();
    } catch (failure) {
      reportError(failure);
    }
  }

  async function revoke(grant: GrantRow) {
    try {
      await api.del(`${root}/grants/${grant.id}`);
      toast({ message: "Grant revoked", tone: "ok" });
      await refresh();
    } catch (failure) {
      reportError(failure);
    }
  }

  async function confirmDelete() {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      await api.del(`${root}/${encodeURIComponent(deleting.slug)}`);
      setDeleting(null);
      toast({ message: "Connection deleted", tone: "ok" });
      await refresh();
    } catch (failure) {
      reportError(failure);
    } finally {
      setDeleteBusy(false);
    }
  }

  const tabs: Tab[] = [
    { id: "catalogue", label: "Catalogue" },
    { id: "approvals", label: `Requests${requests.length ? ` · ${requests.length}` : ""}` },
    { id: "grants", label: "Grants" },
    ...(catalogue.can_admin ? [{ id: "calls", label: "Call log" }] : []),
  ];

  return (
    <section className="page connections-page">
      <PageHeader
        title="Connections"
        description="Use shared services through your own access grant. Upstream credentials stay here."
        actions={
          <>
            <Button
              onClick={() => {
                setLoading(true);
                void refresh();
              }}
              busy={loading}
            >
              Refresh
            </Button>
            {catalogue.can_admin ? <Button variant="primary" onClick={openCreate}>Add connection</Button> : null}
          </>
        }
      />

      {notice ? (
        <p className="connections-notice" role={notice.error ? "alert" : "status"}>
          <StatusDot tone={notice.error ? "error" : "ok"} label={notice.text} />
        </p>
      ) : null}

      <Tabs tabs={tabs} value={section} onChange={(value) => setSection(value as Section)} label="Connections sections" />
      <div className="connections-panel" role="tabpanel">
        {loading ? (
          <div className="connections-loading"><Spinner label="Loading connections" /></div>
        ) : section === "catalogue" ? (
          <CatalogueView
            canAdmin={catalogue.can_admin}
            connections={catalogue.items}
            onEdit={(connection) => void openEdit(connection)}
            onRequest={(slug) => dispatchRequest({ type: "open", slug })}
            onCreate={openCreate}
            onRemove={setDeleting}
          />
        ) : section === "approvals" ? (
          <RequestsView requests={requests} onDecide={(row, decision) => void decide(row, decision)} />
        ) : section === "grants" ? (
          <GrantsView grants={grants} groups={groups} onRevoke={(grant) => void revoke(grant)} />
        ) : (
          <CallsView calls={calls} />
        )}
      </div>

      <section className="connections-howto" aria-labelledby="connections-howto-title">
        <h2 id="connections-howto-title">Call a connection</h2>
        <div className="connections-examples">
          <div>
            <h3>curl</h3>
            <pre>{`curl -H 'Authorization: Bearer $OMZ_API_KEY' \\\n  'https://your-server/api/v1/connections/<slug>/proxy/v1/items'`}</pre>
          </div>
          <div>
            <h3>omzero</h3>
            <pre>omzero connections proxy path &lt;slug&gt; v1/items</pre>
          </div>
          <p>MCP tool: <code>connections_proxy</code></p>
        </div>
      </section>

      {requestDialog.open ? (
        <Dialog
          open
          title={`Request access to ${requestDialog.slug}`}
          onClose={() => dispatchRequest({ type: "close" })}
          footer={
            <>
              <Button variant="ghost" onClick={() => dispatchRequest({ type: "close" })}>Cancel</Button>
              <Button variant="primary" type="submit" form="connections-request-form" busy={requestBusy}>Send request</Button>
            </>
          }
        >
          <form id="connections-request-form" className="connections-form" onSubmit={(event) => void submitRequest(event)}>
            <fieldset className="connections-choice-fieldset">
              <legend>Access level</legend>
              <div className="connections-choice-list">
                {accessLevels.map((level) => (
                  <label className="connections-choice" key={level.id}>
                    <input
                      type="radio"
                      name="request-level"
                      value={level.id}
                      checked={requestDialog.level === level.id}
                      onChange={() => dispatchRequest({ type: "level", level: level.id })}
                    />
                    <span><strong>{level.label}</strong><small>{level.detail}</small></span>
                  </label>
                ))}
              </div>
            </fieldset>
            <Field label="Reason for access">
              {(id) => (
                <Textarea
                  id={id}
                  name="reason"
                  required
                  maxLength={2000}
                  rows={4}
                  value={requestDialog.reason}
                  onChange={(event) => dispatchRequest({ type: "reason", reason: event.target.value })}
                />
              )}
            </Field>
          </form>
        </Dialog>
      ) : null}

      {formOpen && catalogue.can_admin ? (
        <Dialog
          open
          wide
          title={editing ? `Edit ${editing}` : "Add a connection"}
          onClose={() => setFormOpen(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setFormOpen(false)}>Cancel</Button>
              <Button variant="primary" type="submit" form="connections-admin-form" busy={formBusy}>
                {editing ? "Save changes" : "Create connection"}
              </Button>
            </>
          }
        >
          <form id="connections-admin-form" className="connections-form" onSubmit={(event) => void submitConnection(event)}>
            <Field label="Name">
              {(id) => <Input id={id} name="name" required maxLength={200} value={form.name} onChange={(event) => patchForm({ name: event.target.value })} />}
            </Field>
            <Field label="Slug" hint="Lowercase letters, numbers, and hyphens.">
              {(id) => <Input id={id} name="slug" required pattern="[a-z0-9-]+" maxLength={68} value={form.slug} onChange={(event) => patchForm({ slug: event.target.value })} />}
            </Field>
            <Field label="Upstream base URL" hint="Use the service root, without a query string or credentials.">
              {(id) => <Input id={id} name="base_url" required type="url" value={form.base_url} placeholder="https://service.example" onChange={(event) => patchForm({ base_url: event.target.value })} />}
            </Field>
            <fieldset className="connections-choice-fieldset">
              <legend>Authentication</legend>
              <div className="connections-auth-options">
                {authKinds.map((kind) => (
                  <label className="connections-auth-option" key={kind.id}>
                    <input
                      type="radio"
                      name="auth-kind"
                      value={kind.id}
                      checked={form.auth_kind === kind.id}
                      onChange={() => patchForm({
                        auth_kind: kind.id,
                        auth_parameter: kind.id === "header" || kind.id === "query" ? form.auth_parameter : "",
                      })}
                    />
                    <span>{kind.label}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            {(form.auth_kind === "header" || form.auth_kind === "query") ? (
              <Field label={form.auth_kind === "header" ? "Header name" : "Query parameter"}>
                {(id) => <Input id={id} name="auth_parameter" required value={form.auth_parameter} onChange={(event) => patchForm({ auth_parameter: event.target.value })} />}
              </Field>
            ) : null}
            <Field
              label={editing ? "Replace upstream secret (leave blank to keep the current one)" : "Upstream secret"}
              hint="Write-only. It is encrypted before storage and never shown again."
            >
              {(id) => <Input id={id} name="secret" type="password" autoComplete="new-password" value={form.secret} onChange={(event) => patchForm({ secret: event.target.value })} />}
            </Field>
            <Field label="Description">
              {(id) => <Textarea id={id} name="description" rows={3} value={form.description} onChange={(event) => patchForm({ description: event.target.value })} />}
            </Field>
            <Field label="Approvers" hint="People who may approve access requests. Admins always may.">
              {(id) => <PeoplePicker id={id} value={form.people} onChange={(people) => patchForm({ people })} />}
            </Field>
            <fieldset className="connections-choice-fieldset">
              <legend>Approver groups</legend>
              <GroupPicker groups={groups} value={form.groups} onChange={(chosen) => patchForm({ groups: chosen })} />
            </fieldset>
          </form>
        </Dialog>
      ) : null}

      {deleting ? (
        <Dialog
          open
          title={`Delete ${deleting.name}?`}
          onClose={() => setDeleting(null)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setDeleting(null)}>Keep connection</Button>
              <Button variant="danger" onClick={() => void confirmDelete()} busy={deleteBusy}>Delete connection</Button>
            </>
          }
        >
          <p>This removes the service, its access grants, approvers, and pending requests. Call history remains.</p>
        </Dialog>
      ) : null}
    </section>
  );
}

function CatalogueView({
  connections,
  canAdmin,
  onRequest,
  onEdit,
  onCreate,
  onRemove,
}: {
  connections: Connection[];
  canAdmin: boolean;
  onRequest: (slug: string) => void;
  onEdit: (connection: Connection) => void;
  onCreate: () => void;
  onRemove: (connection: Connection) => void;
}) {
  if (!connections.length) {
    return (
      <EmptyState
        title="No connections yet"
        body={canAdmin ? "Add a service to start the catalogue." : "There are no services in the catalogue yet."}
        action={canAdmin ? <Button variant="primary" onClick={onCreate}>Add connection</Button> : null}
      />
    );
  }
  return (
    <div className="connections-cards">
      {connections.map((connection) => (
        <article className="connection-card" key={connection.id}>
          <div>
            <div className="connection-card-title">
              <h2>{connection.name}</h2>
              <AccessStatus level={connection.my_access} />
            </div>
            <p className="connection-description">{connection.description || "No description"}</p>
            <dl className="connection-meta">
              <div><dt>Slug</dt><dd><code>{connection.slug}</code></dd></div>
              <div><dt>Auth</dt><dd>{authLabel(connection)}</dd></div>
              {connection.auth_kind !== "none" ? (
                <div><dt>Credential</dt><dd>{connection.secret_set ? "Configured" : "Not set"}</dd></div>
              ) : null}
            </dl>
          </div>
          <div className="connection-card-actions">
            {!connection.my_access || connection.my_access === "read" ? (
              <Button onClick={() => onRequest(connection.slug)}>
                {connection.my_access ? "Request write" : "Request access"}
              </Button>
            ) : null}
            {canAdmin ? <Button onClick={() => onEdit(connection)}>Edit</Button> : null}
            {canAdmin ? <Button variant="ghost" onClick={() => onRemove(connection)}>Delete</Button> : null}
          </div>
        </article>
      ))}
    </div>
  );
}

function RequestsView({ requests, onDecide }: { requests: RequestRow[]; onDecide: (request: RequestRow, decision: "approve" | "deny") => void }) {
  const columns: Column<RequestRow>[] = [
    { key: "service", header: "Service", render: (row) => row.connection_slug },
    { key: "level", header: "Level", render: (row) => row.level },
    { key: "reason", header: "Reason", render: (row) => row.reason },
    { key: "requester", header: "Requester", render: (row) => <PersonChip id={row.requester} /> },
    { key: "state", header: "State", render: (row) => <RequestStatus state={row.status} /> },
    {
      key: "actions",
      header: "",
      render: (row) => row.can_decide && row.status === "pending" ? (
        <span className="connections-row-actions">
          <Button size="sm" variant="ghost" onClick={() => onDecide(row, "approve")}>Approve</Button>
          <Button size="sm" variant="ghost" onClick={() => onDecide(row, "deny")}>Deny</Button>
        </span>
      ) : null,
    },
  ];
  return (
    <Table
      columns={columns}
      rows={requests}
      rowKey={(row) => row.id}
      label="Access requests"
      empty={<EmptyState title="No pending requests" body="New access requests will appear here." />}
    />
  );
}

function GrantsView({ grants, groups, onRevoke }: { grants: GrantRow[]; groups: GroupRef[]; onRevoke: (grant: GrantRow) => void }) {
  const visible = grants.filter((grant) => !grant.revoked_at);
  const groupName = (id: string) => {
    const group = groups.find((item) => item.id === id);
    return group ? group.path || group.name : shortId(id);
  };
  const columns: Column<GrantRow>[] = [
    { key: "service", header: "Service", render: (row) => row.connection_slug },
    {
      key: "target",
      header: "Granted to",
      render: (row) => row.target_kind === "person"
        ? <PersonChip id={row.target_id} />
        : <span title={row.target_id}>Group {groupName(row.target_id)}</span>,
    },
    { key: "level", header: "Level", render: (row) => row.level },
    { key: "expiry", header: "Expires", render: (row) => row.expires_at ? formatDate(row.expires_at) : "Never" },
    { key: "state", header: "State", render: () => <StatusDot tone="ok" label="Active" /> },
    { key: "actions", header: "", render: (row) => row.can_revoke ? <Button size="sm" variant="ghost" onClick={() => onRevoke(row)}>Revoke</Button> : null },
  ];
  return (
    <Table
      columns={columns}
      rows={visible}
      rowKey={(row) => row.id}
      label="Access grants"
      empty={<EmptyState title="No active grants" body="Approved access will appear here." />}
    />
  );
}

function CallsView({ calls }: { calls: CallRow[] }) {
  const columns: Column<CallRow>[] = [
    { key: "when", header: "When", render: (row) => formatDate(row.created_at) },
    { key: "who", header: "Who", render: (row) => <PersonChip id={row.actor_id} /> },
    { key: "service", header: "Service", render: (row) => row.connection_slug },
    { key: "request", header: "Request", render: (row) => <code>{row.method} {row.path}</code> },
    { key: "status", header: "Status", render: (row) => <StatusDot tone={row.status >= 400 ? "error" : "ok"} label={row.status} /> },
    { key: "duration", header: "Duration", render: (row) => <span className="connections-number">{row.duration_ms} ms</span> },
  ];
  return (
    <Table
      columns={columns}
      rows={calls}
      rowKey={(row) => `${row.created_at}-${row.actor_id}-${row.method}-${row.path}`}
      label="Proxy call log"
      empty={<EmptyState title="No proxy calls recorded" body="Calls will appear here after a service is used." />}
    />
  );
}

function AccessStatus({ level }: { level: AccessLevel | null }) {
  if (!level) return <StatusDot tone="neutral" label="No access" />;
  return <StatusDot tone="ok" label={`${level} access`} />;
}

function RequestStatus({ state }: { state: string }) {
  if (state === "approved") return <StatusDot tone="ok" label="Approved" />;
  if (state === "denied") return <StatusDot tone="error" label="Denied" />;
  return <StatusDot tone="warn" label="Pending" />;
}

function authLabel(connection: Connection): string {
  if (connection.auth_kind === "none") return "None";
  if (connection.auth_kind === "header" || connection.auth_kind === "query") {
    return `${connection.auth_kind}: ${connection.auth_parameter ?? ""}`;
  }
  return connection.auth_kind;
}

function formatDate(value: string): string {
  return new Date(value).toLocaleString();
}
