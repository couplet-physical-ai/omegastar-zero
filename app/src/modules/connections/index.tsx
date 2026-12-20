import { useCallback, useEffect, useRef, useState } from "react";

import { ApiError, api } from "../../api/client";
import { haptic } from "../../mobile/native";
import {
  Button,
  Dialog,
  EmptyState,
  fieldAria,
  FieldGroup,
  FormDialog,
  formKey,
  Icon,
  PageHeader,
  PickerField,
  SecretField,
  Spinner,
  StatusDot,
  Table,
  Tabs,
  TextAreaField,
  TextField,
  useForm,
  useToast,
  type Column,
  type Tab,
} from "../../ui";
import { formatDateTime } from "../erp/format";
import { CallExamples } from "./CallExamples";
import { personCreator } from "../people/creators";
import { GroupPicker, PersonChip, shortId, type GroupRef } from "./people";
import {
  type AuthKind,
  type ConnectionValues,
  connectionRules,
  connectionServerCodes,
  type RequestValues,
  requestRules,
  usesParameter,
} from "./rules";
import type { AccessLevel } from "./state";
import "./connections.css";

type TargetKind = "person" | "group";
type Section = "catalogue" | "approvals" | "grants" | "calls";

const SECTIONS: readonly Section[] = ["catalogue", "approvals", "grants", "calls"];

/** The section a link asks for with `?section=`, such as a request notification's link to Requests. */
export function linkedSection(search: string): Section | null {
  const wanted = new URLSearchParams(search).get("section");
  return SECTIONS.find((section) => section === wanted) ?? null;
}

/** The request a link points at with `?request=`, such as the one a request notification is about. */
export function linkedRequestId(search: string): string | null {
  return new URLSearchParams(search).get("request") || null;
}

/** The requests with the linked one first; the rest keep their order. */
export function linkedFirst<T extends { id: string }>(rows: T[], linked: string | null): T[] {
  const index = linked ? rows.findIndex((row) => row.id === linked) : -1;
  if (index <= 0) return rows;
  return [rows[index] as T, ...rows.slice(0, index), ...rows.slice(index + 1)];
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
  /** The caller asked and it is still pending. */
  can_withdraw: boolean;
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

const blankConnection: ConnectionValues = {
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
  const [linkedRequest, setLinkedRequest] = useState<string | null>(() => linkedRequestId(window.location.search));
  useEffect(() => {
    const follow = () => {
      const linked = linkedSection(window.location.search);
      if (linked) setSection(linked);
      const request = linkedRequestId(window.location.search);
      if (request) setLinkedRequest(request);
    };
    window.addEventListener("popstate", follow);
    return () => window.removeEventListener("popstate", follow);
  }, []);
  const [requestSlug, setRequestSlug] = useState<string | null>(null);
  const [withdrawing, setWithdrawing] = useState<RequestRow | null>(null);
  const [editing, setEditing] = useState<{ slug: string | null; initial: ConnectionValues } | null>(null);
  const [deleting, setDeleting] = useState<Connection | null>(null);
  const [loading, setLoading] = useState(true);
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

  function openCreate() {
    setEditing({ slug: null, initial: blankConnection });
  }

  async function openEdit(connection: Connection) {
    try {
      const approvers = (await api.get<Items<{ target_kind: TargetKind; target_id: string }>>(
        `${root}/${encodeURIComponent(connection.slug)}/approvers`,
      )).items;
      setEditing({ slug: connection.slug, initial: {
        name: connection.name,
        slug: connection.slug,
        description: connection.description,
        base_url: connection.base_url,
        auth_kind: connection.auth_kind,
        auth_parameter: connection.auth_parameter ?? "",
        secret: "",
        people: approvers.filter((item) => item.target_kind === "person").map((item) => item.target_id),
        groups: approvers.filter((item) => item.target_kind === "group").map((item) => item.target_id),
      } });
    } catch (failure) {
      reportError(failure);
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

  const serviceName = (slug: string) => catalogue.items.find((item) => item.slug === slug)?.name || slug;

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
            onRequest={setRequestSlug}
            onRemove={setDeleting}
          />
        ) : section === "approvals" ? (
          <RequestsView requests={requests} linked={linkedRequest} serviceName={serviceName} onDecide={(row, decision) => void decide(row, decision)} onWithdraw={setWithdrawing} />
        ) : section === "grants" ? (
          <GrantsView grants={grants} groups={groups} serviceName={serviceName} onRevoke={(grant) => void revoke(grant)} />
        ) : (
          <CallsView calls={calls} serviceName={serviceName} />
        )}
      </div>

      {catalogue.items.length ? (
        <details className="connections-howto">
          <summary>
            <Icon name="chevronRight" size={14} />
            Call a connection from code
          </summary>
          <CallExamples connections={catalogue.items} />
        </details>
      ) : null}

      {requestSlug ? (
        <RequestDialog
          key={requestSlug}
          slug={requestSlug}
          onClose={() => setRequestSlug(null)}
          onSent={() => {
            setRequestSlug(null);
            toast({ message: "Access request sent", tone: "ok" });
            void refresh();
          }}
        />
      ) : null}

      {withdrawing ? (
        <WithdrawDialog
          request={withdrawing}
          service={serviceName(withdrawing.connection_slug)}
          onClose={() => setWithdrawing(null)}
          onWithdrawn={() => {
            setWithdrawing(null);
            toast({ message: "Request withdrawn", tone: "ok" });
            void refresh();
          }}
        />
      ) : null}

      {editing && catalogue.can_admin ? (
        <ConnectionDialog
          key={editing.slug ?? "new"}
          slug={editing.slug}
          initial={editing.initial}
          groups={groups}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            toast({ message: editing.slug ? "Connection updated" : "Connection created", tone: "ok" });
            void refresh();
          }}
        />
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

function WithdrawDialog({ request, service, onClose, onWithdrawn }: { request: RequestRow; service: string; onClose: () => void; onWithdrawn: () => void }) {
  const form = useForm({
    formKey: null,
    initial: {},
    onSubmit: () => api.del(`${root}/requests/${request.id}`),
    onSuccess: onWithdrawn,
  });
  return (
    <FormDialog
      danger
      form={form}
      title={`Withdraw your request for ${service}?`}
      description="The approvers won't see it any more. You can ask again later."
      submit="Withdraw request"
      onClose={onClose}
    />
  );
}

function RequestDialog({ slug, onClose, onSent }: { slug: string; onClose: () => void; onSent: () => void }) {
  const form = useForm({
    formKey: formKey("connections", "request", slug),
    initial: { level: "read", reason: "" } as RequestValues,
    rules: requestRules,
    onSubmit: (values: RequestValues) => api.post(`${root}/requests`, { connection_slug: slug, level: values.level, reason: values.reason }),
    onSuccess: onSent,
  });
  return (
    <FormDialog form={form} title={`Request access to ${slug}`} submit="Send request" onClose={onClose} className="connections-form">
      <FieldGroup name="level" label="Access level" className="connections-choice-fieldset">
        {(level) => (
          <div className="connections-choice-list">
            {accessLevels.map((item, index) => (
              <label className="connections-choice" key={item.id}>
                <input
                  type="radio"
                  name="request-level"
                  value={item.id}
                  checked={level.value === item.id}
                  onChange={() => level.onChange(item.id)}
                  {...(index === 0 ? { id: level.id, ...fieldAria(level) } : {})}
                />
                <span><strong>{item.label}</strong><small>{item.detail}</small></span>
              </label>
            ))}
          </div>
        )}
      </FieldGroup>
      <TextAreaField name="reason" label="Reason for access" rows={4} />
    </FormDialog>
  );
}

function ConnectionDialog({
  slug,
  initial,
  groups,
  onClose,
  onSaved,
}: {
  slug: string | null;
  initial: ConnectionValues;
  groups: GroupRef[];
  onClose: () => void;
  onSaved: () => void;
}) {
  // Once a new connection is made, Try again after a failed secret or approvers step updates it instead of making another.
  const saved = useRef(slug);
  const form = useForm({
    formKey: formKey("connections", "connection", slug ?? "new"),
    initial,
    rules: connectionRules,
    serverCodes: connectionServerCodes,
    onSubmit: async (values: ConnectionValues) => {
      const input = {
        name: values.name.trim(),
        slug: values.slug.trim(),
        description: values.description,
        base_url: values.base_url.trim(),
        auth_kind: values.auth_kind,
        auth_parameter: usesParameter(values.auth_kind) ? values.auth_parameter.trim() || null : null,
      };
      const target = saved.current;
      const connection = target
        ? await api.put<Connection>(`${root}/${encodeURIComponent(target)}`, input)
        : await api.post<Connection>(root, input);
      saved.current = connection.slug;
      const path = `${root}/${encodeURIComponent(connection.slug)}`;
      if (values.secret.trim()) await api.put(`${path}/secret`, { secret: values.secret });
      await api.put(`${path}/approvers`, { people: values.people, groups: values.groups });
    },
    onSuccess: onSaved,
  });
  const kind = form.values.auth_kind;
  return (
    <FormDialog form={form} wide title={slug ? `Edit ${slug}` : "Add a connection"} submit={slug ? "Save changes" : "Create connection"} onClose={onClose} className="connections-form">
      <TextField name="name" label="Name" />
      <TextField name="slug" label="Slug" hint="Lowercase letters, numbers, and hyphens." />
      <TextField name="base_url" label="Upstream base URL" type="url" placeholder="https://service.example" hint="Use the service root, without a query string or credentials." />
      <FieldGroup name="auth_kind" label="Authentication" className="connections-choice-fieldset">
        {(field) => (
          <div className="connections-auth-options">
            {authKinds.map((item, index) => (
              <label className="connections-auth-option" key={item.id}>
                <input
                  type="radio"
                  name="auth-kind"
                  value={item.id}
                  checked={kind === item.id}
                  onChange={() => form.patch((values) => ({ auth_kind: item.id, auth_parameter: usesParameter(item.id) ? values.auth_parameter : "" }))}
                  {...(index === 0 ? { id: field.id, ...fieldAria(field) } : {})}
                />
                <span>{item.label}</span>
              </label>
            ))}
          </div>
        )}
      </FieldGroup>
      {usesParameter(kind) ? <TextField name="auth_parameter" label={kind === "header" ? "Header name" : "Query parameter"} /> : null}
      <SecretField
        name="secret"
        label={slug ? "Replace upstream secret (leave blank to keep the current one)" : "Upstream secret"}
        hint="Write-only. It is encrypted before storage and never shown again."
      />
      <TextAreaField name="description" label="Description" rows={3} />
      <PickerField
        name="people"
        label="Approvers"
        hint="People who may approve access requests. Admins always may."
        placeholder="Search people by name or email"
        create={personCreator}
      />
      <FieldGroup name="groups" label="Approver groups" className="connections-choice-fieldset">
        {(field) => <GroupPicker groups={groups} field={field} />}
      </FieldGroup>
    </FormDialog>
  );
}

function CatalogueView({
  connections,
  canAdmin,
  onRequest,
  onEdit,
  onRemove,
}: {
  connections: Connection[];
  canAdmin: boolean;
  onRequest: (slug: string) => void;
  onEdit: (connection: Connection) => void;
  onRemove: (connection: Connection) => void;
}) {
  if (!connections.length) {
    return (
      <EmptyState
        title="No connections yet"
        body={canAdmin ? "Add a service with Add connection above to start the catalogue." : "There are no services in the catalogue yet."}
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

function RequestsView({
  requests,
  linked,
  serviceName,
  onDecide,
  onWithdraw,
}: {
  requests: RequestRow[];
  linked: string | null;
  serviceName: (slug: string) => string;
  onDecide: (request: RequestRow, decision: "approve" | "deny") => void;
  onWithdraw: (request: RequestRow) => void;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const target = linked !== null && requests.some((row) => row.id === linked) ? linked : null;
  useEffect(() => {
    if (!target) return;
    wrap.current?.querySelector(`[data-linked-request="${CSS.escape(target)}"]`)?.closest("tr")?.scrollIntoView?.({ block: "nearest" });
  }, [target]);
  const columns: Column<RequestRow>[] = [
    {
      key: "service",
      header: "Service",
      render: (row) => row.id === linked
        ? <span className="connections-linked" data-linked-request={row.id} title="The request your notification is about">{serviceName(row.connection_slug)}</span>
        : serviceName(row.connection_slug),
    },
    { key: "level", header: "Level", render: (row) => row.level },
    { key: "reason", header: "Reason", render: (row) => row.reason },
    { key: "requester", header: "Requester", render: (row) => <PersonChip id={row.requester} /> },
    { key: "state", header: "State", render: (row) => <RequestStatus state={row.status} /> },
    {
      key: "actions",
      header: "",
      render: (row) => (row.can_decide && row.status === "pending") || row.can_withdraw ? (
        <span className="connections-row-actions">
          {row.can_decide && row.status === "pending" ? (
            <>
              <Button size="sm" variant="ghost" onClick={() => onDecide(row, "approve")}>Approve</Button>
              <Button size="sm" variant="ghost" onClick={() => onDecide(row, "deny")}>Deny</Button>
            </>
          ) : null}
          {row.can_withdraw ? <Button size="sm" variant="ghost" onClick={() => onWithdraw(row)}>Withdraw</Button> : null}
        </span>
      ) : null,
    },
  ];
  return (
    <div ref={wrap}>
      <Table
        columns={columns}
        rows={linkedFirst(requests, linked)}
        rowKey={(row) => row.id}
        label="Access requests"
        empty={<EmptyState title="No pending requests" body="New access requests will appear here." />}
      />
    </div>
  );
}

function GrantsView({ grants, groups, serviceName, onRevoke }: { grants: GrantRow[]; groups: GroupRef[]; serviceName: (slug: string) => string; onRevoke: (grant: GrantRow) => void }) {
  const visible = grants.filter((grant) => !grant.revoked_at);
  const groupName = (id: string) => {
    const group = groups.find((item) => item.id === id);
    return group ? group.path || group.name : shortId(id);
  };
  const columns: Column<GrantRow>[] = [
    { key: "service", header: "Service", render: (row) => serviceName(row.connection_slug) },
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

function CallsView({ calls, serviceName }: { calls: CallRow[]; serviceName: (slug: string) => string }) {
  const columns: Column<CallRow>[] = [
    { key: "when", header: "When", render: (row) => formatDate(row.created_at) },
    { key: "who", header: "Who", render: (row) => <PersonChip id={row.actor_id} /> },
    { key: "service", header: "Service", render: (row) => serviceName(row.connection_slug) },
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
  return formatDateTime(value, typeof navigator === "undefined" ? undefined : navigator.language || undefined);
}
