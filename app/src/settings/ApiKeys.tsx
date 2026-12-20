import { useState } from "react";

import "./apikeys.css";

import { api } from "../api/client";
import { moduleLabel } from "../modules/access/state";
import { formatDate } from "../modules/erp/format";
import { useSession } from "../shell/session";
import { useLoad } from "../shell/useLoad";
import {
  Badge,
  Button,
  Checkbox,
  type Column,
  CopyButton,
  CopyField,
  Dialog,
  EmptyState,
  fieldAria,
  FieldGroup,
  FormDialog,
  formKey,
  Spinner,
  Table,
  TextField,
  Toolbar,
  useForm,
  useToast,
} from "../ui";
import { type AgentKey, AgentPromptText, useAgentKey } from "./ConnectAgent";
import { keyRules, keyServerCodes, type NewKeyValues } from "./rules";

export interface ApiKey {
  id: string;
  name: string;
  scopes: string[];
  created_at?: string | null;
  last_used_at?: string | null;
  /** Made without scopes of its own: it holds what its owner holds, modules added later included. */
  follows_owner?: boolean;
  /** Modules added after the key was made that its owner can use and the key cannot reach (server 0.3.0 and later). */
  cannot_reach?: string[];
}

/** `GET /api/keys` answers a page; accept a bare array too. */
export const keyItems = (data: { items: ApiKey[] } | ApiKey[] | undefined): ApiKey[] =>
  Array.isArray(data) ? data : (data?.items ?? []);

const BUILT_IN_ROLES = new Set(["admin", "member", "guest"]);

/** Scopes a key may carry: built-in roles and permissions. Custom roles reach a key through their permissions. */
export const scopeChoices = (roles: string[], permissions: string[]): string[] => [
  ...new Set([...roles.filter((role) => BUILT_IN_ROLES.has(role)), ...permissions]),
];

/** Roles first, then permissions grouped by module: `[["Roles", [...]], ["chat", ["read", "write"]], …]`. */
export function groupScopes(scopes: readonly string[]): [string, string[]][] {
  const groups = new Map<string, string[]>();
  for (const scope of scopes) {
    const at = scope.indexOf(":");
    const group = at < 0 ? "Roles" : scope.slice(0, at);
    const name = at < 0 ? scope : scope.slice(at + 1);
    groups.set(group, [...(groups.get(group) ?? []), name]);
  }
  const roles = groups.get("Roles");
  groups.delete("Roles");
  const rest = [...groups].toSorted(([a], [b]) => a.localeCompare(b));
  return roles ? [["Roles", roles], ...rest] : rest;
}

/** A scope as a person reads it: `admin` is Admin, `erp:approve` is ERP approve, `x.vendor_list:read` is Vendor list API read. */
export function scopeLabel(scope: string): string {
  const at = scope.indexOf(":");
  if (at < 0) return scope ? scope.charAt(0).toUpperCase() + scope.slice(1) : scope;
  return `${moduleLabel(scope.slice(0, at))} ${scope.slice(at + 1).replace(/_/g, " ")}`;
}

/** The scopes a key list shows inline: roles first, at most `max`, and how many more there are. */
export function scopePreview(scopes: readonly string[], max = 3): { shown: string[]; more: number } {
  const ordered = [...scopes.filter((scope) => !scope.includes(":")), ...scopes.filter((scope) => scope.includes(":"))];
  const shown = ordered.length > max + 1 ? ordered.slice(0, max) : ordered;
  return { shown, more: ordered.length - shown.length };
}

const localDay = (at: Date) => `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;

/** A key's date the way every module writes one: `Dec 20`, with the year only when it is not this year. */
export function keyDate(value: string | null | undefined, fallback = "—", today = new Date()): string {
  if (!value) return fallback;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return fallback;
  return formatDate(localDay(date), undefined, localDay(today));
}

/** The line under a key that cannot reach modules added after it was made, or null when it reaches them all. */
export function reachHint(names: readonly string[] | undefined): string | null {
  if (!names?.length) return null;
  const list = new Intl.ListFormat("en-GB", { type: "conjunction" }).format(names);
  return names.length === 1
    ? `Made before ${list} was added: this key cannot reach it.`
    : `Made before ${list} were added: this key cannot reach them.`;
}

/** The key's name and, for a key made before some modules, the line that says so with a one-click Reconnect. */
function KeyName({ apiKey, busy, onReconnect }: { apiKey: ApiKey; busy: boolean; onReconnect: (key: ApiKey) => void }) {
  const hint = reachHint(apiKey.cannot_reach);
  if (!hint) return <span className="strong">{apiKey.name}</span>;
  return (
    <span className="settings__key-name">
      <span className="strong">{apiKey.name}</span>
      <span className="settings__key-hint">
        <span>{hint}</span>
        <Button size="sm" busy={busy} aria-label={`Reconnect ${apiKey.name}`} onClick={() => onReconnect(apiKey)}>
          Reconnect
        </Button>
      </span>
    </span>
  );
}

/** After Reconnect: the new key's prompt, then the old key, which stays until the person revokes it. */
function Reconnected({ made, old, revoked, onRevoke, onClose }: { made: AgentKey; old: ApiKey; revoked: boolean; onRevoke: () => void; onClose: () => void }) {
  return (
    <Dialog open wide title="New key and prompt" onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
      <p className="settings__note">Copy this prompt into your agent now. It holds the new key “{made.name}”, which is shown only once.</p>
      <AgentPromptText prompt={made.prompt} />
      <div className="row settings__reconnect-copy">
        <CopyButton text={made.prompt} label="Copy prompt" />
      </div>
      <div className="settings__old-key">
        {revoked ? (
          <p className="settings__note">Revoked “{old.name}”.</p>
        ) : (
          <>
            <p className="settings__note">An agent may still be using “{old.name}”. Revoke it once the agent works with the new key.</p>
            <Button size="sm" variant="danger" onClick={onRevoke}>
              Revoke the old key
            </Button>
          </>
        )}
      </div>
    </Dialog>
  );
}

function Scopes({ apiKey, onDetails }: { apiKey: ApiKey; onDetails: (key: ApiKey) => void }) {
  if (!apiKey.scopes.length) return <span className="muted">none</span>;
  const { shown, more } = scopePreview(apiKey.scopes);
  return (
    <span className="badges settings__key-scopes">
      {shown.map((scope) => (
        <Badge key={scope}>{scopeLabel(scope)}</Badge>
      ))}
      {more ? (
        <button type="button" className="settings__more" onClick={() => onDetails(apiKey)} aria-label={`All ${apiKey.scopes.length} scopes of ${apiKey.name}`}>
          +{more} more
        </button>
      ) : null}
    </span>
  );
}

function ScopeDetails({ apiKey, onClose }: { apiKey: ApiKey; onClose: () => void }) {
  return (
    <Dialog open title={`Scopes of “${apiKey.name}”`} onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
      <p className="settings__note">
        {apiKey.scopes.length} {apiKey.scopes.length === 1 ? "scope" : "scopes"}. A key can do what these allow and what you can do yourself, nothing more.
      </p>
      <dl className="settings__scope-groups">
        {groupScopes(apiKey.scopes).map(([group, names]) => (
          <div key={group} className="settings__scope-group">
            <dt>{group === "Roles" ? group : moduleLabel(group)}</dt>
            <dd className="badges">
              {names.map((name) => (
                <Badge key={name}>{group === "Roles" ? scopeLabel(name) : name.replace(/_/g, " ")}</Badge>
              ))}
            </dd>
          </div>
        ))}
      </dl>
    </Dialog>
  );
}

const scopeOf = (group: string, level: string): string => (group === "Roles" ? level : `${group}:${level}`);

/** The scope checkboxes, grouped as the key list shows them; one field of the form, a list of scopes. */
function ScopeField({ choices }: { choices: string[] }) {
  const groups = groupScopes(choices);
  const first = groups[0] ? scopeOf(groups[0][0], groups[0][1][0] ?? "") : "";
  return (
    <FieldGroup name="scopes" label="Scopes" className="settings__scopes">
      {(field) => {
        const scopes = Array.isArray(field.value) ? (field.value as string[]) : [];
        return groups.map(([group, names]) => (
          <div key={group} className="settings__scope-row" role="group" aria-labelledby={`${field.id}-${group}`}>
            <span id={`${field.id}-${group}`} className="settings__scope-name">
              {group === "Roles" ? group : moduleLabel(group)}
            </span>
            <span className="settings__scope-levels">
              {names.map((level) => {
                const scope = scopeOf(group, level);
                return (
                  <Checkbox
                    key={scope}
                    name="scopes"
                    value={scope}
                    label={group === "Roles" ? scopeLabel(level) : level.replace(/_/g, " ")}
                    aria-label={scopeLabel(scope)}
                    checked={scopes.includes(scope)}
                    onChange={(on) => field.onChange(on ? [...scopes, scope] : scopes.filter((item) => item !== scope))}
                    {...(scope === first ? { id: field.id, ...fieldAria(field) } : {})}
                  />
                );
              })}
            </span>
          </div>
        ));
      }}
    </FieldGroup>
  );
}

/** The server's address, as `omzero login` takes it: the page's own in a browser, the server's in the desktop app. */
function serverAddress(): string {
  try {
    return new URL(api.url("/")).origin;
  } catch {
    return window.location.origin;
  }
}

function CreateKey({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const { me } = useSession();
  const choices = scopeChoices(me.roles, me.permissions);
  // The token lives only here, never in the form's values, so no draft can hold it.
  const [token, setToken] = useState<string | null>(null);
  const form = useForm({
    formKey: formKey("settings", "api-key", "new"),
    initial: { name: "", scopes: choices },
    rules: choices.length > 0 ? keyRules : { name: keyRules.name },
    serverCodes: choices.length > 0 ? keyServerCodes : { invalid_name: keyServerCodes.invalid_name },
    onSubmit: (values: NewKeyValues) =>
      api.post<{ token: string }>("/api/keys", { name: values.name.trim(), scopes: values.scopes.filter((scope) => choices.includes(scope)) }),
    onSuccess: (created) => {
      setToken(created.token);
      onCreated();
    },
  });
  if (token) {
    return (
      <Dialog open title="Key created" onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
        <p className="settings__note">Copy the key now. It is shown only once.</p>
        <CopyField text={token} label="API key" />
        <p className="settings__note">
          Use it with <code>omzero login {serverAddress()} --api-key -</code> for the CLI, or send it as{" "}
          <code>Authorization: Bearer &lt;key&gt;</code>.
        </p>
      </Dialog>
    );
  }
  return (
    <FormDialog form={form} title="New API key" submit="Create key" onClose={onClose} className="stack">
      <TextField name="name" label="Name" hint="Where you will use it, such as “laptop CLI” or “build agent”." autoComplete="off" autoFocus />
      {choices.length > 0 ? <ScopeField choices={choices} /> : null}
    </FormDialog>
  );
}

export function ApiKeys() {
  const keys = useLoad(() => api.get<{ items: ApiKey[] } | ApiKey[]>("/api/keys"), "keys");
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const [details, setDetails] = useState<ApiKey | null>(null);
  // The key Reconnect replaces; the new one and its prompt come from Connect an agent's own flow.
  const [replacing, setReplacing] = useState<ApiKey | null>(null);
  const agent = useAgentKey(keys.reload);
  const reconnect = (key: ApiKey) => {
    setReplacing(key);
    void agent.create();
  };
  const toast = useToast();
  const revoke = async (key: ApiKey) => {
    try {
      await api.del(`/api/keys/${encodeURIComponent(key.id)}`);
      toast({ message: `Revoked “${key.name}”`, tone: "ok" });
      keys.reload();
    } catch (failure) {
      toast({ message: "Could not revoke the key", hint: failure instanceof Error ? failure.message : "", tone: "error" });
    } finally {
      setRevoking(null);
    }
  };
  const columns: Column<ApiKey>[] = [
    { key: "name", header: "Name", render: (key) => <KeyName apiKey={key} busy={agent.busy && replacing?.id === key.id} onReconnect={reconnect} /> },
    {
      key: "scopes",
      header: "Scopes",
      render: (key) => <Scopes apiKey={key} onDetails={setDetails} />,
    },
    { key: "created", header: "Created", render: (key) => <span className="muted settings__key-date">{keyDate(key.created_at)}</span> },
    { key: "used", header: "Last used", render: (key) => <span className="muted settings__key-date">{keyDate(key.last_used_at, "Never")}</span> },
    {
      key: "revoke",
      header: <span className="ui-visually-hidden">Actions</span>,
      align: "right",
      render: (key) => (
        <Button size="sm" variant="danger" aria-label={`Revoke ${key.name}`} onClick={() => setRevoking(key)}>
          Revoke
        </Button>
      ),
    },
  ];
  const items = keyItems(keys.data);
  return (
    <div>
      <Toolbar>
        <p className="settings__note">Personal keys act as you, for the CLI, agents and scripts.</p>
        <Toolbar.Spacer />
        <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
          New key
        </Button>
      </Toolbar>
      {keys.loading && !keys.data ? (
        <Spinner />
      ) : keys.error ? (
        <EmptyState icon="key" title="Could not load your keys" body={keys.error.message} action={<Button onClick={keys.reload}>Try again</Button>} />
      ) : (
        <Table
          label="API keys"
          columns={columns}
          rows={items}
          rowKey={(key) => key.id}
          empty={<EmptyState icon="key" title="No API keys yet" body="Create one to use the CLI or connect an agent." />}
        />
      )}
      {details ? <ScopeDetails apiKey={details} onClose={() => setDetails(null)} /> : null}
      {creating ? <CreateKey onClose={() => setCreating(false)} onCreated={keys.reload} /> : null}
      {agent.made && replacing ? (
        <Reconnected
          made={agent.made}
          old={replacing}
          revoked={!items.some((key) => key.id === replacing.id)}
          onRevoke={() => setRevoking(replacing)}
          onClose={() => {
            agent.clear();
            setReplacing(null);
          }}
        />
      ) : null}
      {revoking ? (
        <Dialog
          open
          title="Revoke this key?"
          onClose={() => setRevoking(null)}
          footer={
            <>
              <Button onClick={() => setRevoking(null)}>Cancel</Button>
              <Button variant="primary" onClick={() => void revoke(revoking)}>
                Revoke
              </Button>
            </>
          }
        >
          <p>Anything using “{revoking.name}” stops working right away.</p>
        </Dialog>
      ) : null}
    </div>
  );
}
