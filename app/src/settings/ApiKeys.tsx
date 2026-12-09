import { type FormEvent, useState } from "react";

import { api, ApiError } from "../api/client";
import { useSession } from "../shell/session";
import { useLoad } from "../shell/useLoad";
import {
  Badge,
  Button,
  Checkbox,
  type Column,
  CopyField,
  Dialog,
  EmptyState,
  Field,
  Input,
  Spinner,
  Table,
  Toolbar,
  useToast,
} from "../ui";
import { formatDate } from "./format";

export interface ApiKey {
  id: string;
  name: string;
  scopes: string[];
  created_at?: string | null;
  last_used_at?: string | null;
}

/** `GET /api/keys` answers a page; accept a bare array too. */
export const keyItems = (data: { items: ApiKey[] } | ApiKey[] | undefined): ApiKey[] =>
  Array.isArray(data) ? data : (data?.items ?? []);

const BUILT_IN_ROLES = new Set(["admin", "member", "guest"]);

/** Scopes a key may carry: built-in roles and permissions. Custom roles reach a key through their permissions. */
export const scopeChoices = (roles: string[], permissions: string[]): string[] => [
  ...new Set([...roles.filter((role) => BUILT_IN_ROLES.has(role)), ...permissions]),
];

function CreateKey({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const { me } = useSession();
  const choices = scopeChoices(me.roles, me.permissions);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(choices);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const created = await api.post<{ token: string }>("/api/keys", { name: name.trim(), scopes });
      setToken(created.token);
      onCreated();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  if (token) {
    return (
      <Dialog open title="Key created" onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
        <p className="settings__note">Copy the key now. It is shown only once.</p>
        <CopyField text={token} label="API key" />
        <p className="settings__note">
          Use it with <code>OMZ_API_KEY</code> for the CLI, or as <code>Authorization: Bearer …</code>.
        </p>
      </Dialog>
    );
  }
  return (
    <Dialog
      open
      title="New API key"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="create-key" busy={busy} disabled={!name.trim()}>
            Create key
          </Button>
        </>
      }
    >
      <form id="create-key" className="stack" onSubmit={submit}>
        <Field label="Name" hint="Where you will use it, such as “laptop CLI” or “build agent”." error={error || undefined}>
          {(id) => <Input id={id} value={name} autoFocus onChange={(event) => setName(event.target.value)} />}
        </Field>
        {choices.length > 0 ? (
          <fieldset className="settings__scopes">
            <legend className="ui-field__label">Scopes</legend>
            {choices.map((scope) => (
              <Checkbox
                key={scope}
                label={scope}
                checked={scopes.includes(scope)}
                onChange={(on) => setScopes((all) => (on ? [...all, scope] : all.filter((item) => item !== scope)))}
              />
            ))}
          </fieldset>
        ) : null}
      </form>
    </Dialog>
  );
}

export function ApiKeys() {
  const keys = useLoad(() => api.get<{ items: ApiKey[] } | ApiKey[]>("/api/keys"), "keys");
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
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
    { key: "name", header: "Name", render: (key) => <span className="strong">{key.name}</span> },
    {
      key: "scopes",
      header: "Scopes",
      render: (key) => (
        <span className="badges">
          {key.scopes.length ? key.scopes.map((scope) => <Badge key={scope}>{scope}</Badge>) : <span className="muted">none</span>}
        </span>
      ),
    },
    { key: "created", header: "Created", render: (key) => <span className="muted">{formatDate(key.created_at)}</span> },
    { key: "used", header: "Last used", render: (key) => <span className="muted">{formatDate(key.last_used_at, "never")}</span> },
    {
      key: "revoke",
      header: <span className="ui-visually-hidden">Actions</span>,
      align: "right",
      render: (key) => (
        <Button size="sm" variant="danger" onClick={() => setRevoking(key)}>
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
      {creating ? <CreateKey onClose={() => setCreating(false)} onCreated={keys.reload} /> : null}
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
