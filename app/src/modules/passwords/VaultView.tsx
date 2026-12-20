import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";

import { api } from "../../api/client";
import { useLoad } from "../../shell/useLoad";
import {
  Button,
  EmptyState,
  Icon,
  IconButton,
  PageHeader,
  SearchField,
  Select,
  Spinner,
  StatusDot,
  Table,
  Tabs,
  Toolbar,
  useToast,
} from "../../ui";
import { AccessDialog, type Members } from "./AccessDialog";
import { BiometricSwitch } from "./BiometricControls";
import { ItemDetail } from "./ItemDetail";
import { type CreateCollection, GeneratorDialog, ItemEditor } from "./ItemEditor";
import type { PasswordsStatus } from "./index";
import { lockVault, touchVault } from "./session";
import { type Collection, type Item, type Organization, SHARED_ORG, type VaultData, type VaultSession, emptyItem } from "./vault";

type Scope = "personal" | "shared";

export function hostOf(uri: string): string {
  try {
    return new URL(uri.includes("://") ? uri : `https://${uri}`).host;
  } catch {
    return uri;
  }
}

export function matches(item: Item, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [item.name, item.username, item.notes, ...item.uris].some((text) => text.toLowerCase().includes(needle));
}

/// A list cell with nothing in it, so a phone's card leaves out its label.
export function userCell(item: Item): ReactNode {
  return item.username ? <span className="pw-muted">{item.username}</span> : null;
}

/// The website's host, or nothing when the item has none.
export function siteCell(item: Item): ReactNode {
  const uri = item.uris[0];
  return uri ? <span className="pw-muted">{hostOf(uri)}</span> : null;
}

export async function copy(text: string, what: string, toast: ReturnType<typeof useToast>): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast({ message: `Copied ${what}` });
  } catch {
    toast({ message: `Could not copy the ${what}`, tone: "error" });
  }
}

const canManage = (org: Organization | undefined): boolean => org !== undefined && (org.type === 0 || org.type === 1);

/** People with a vault who cannot open Shared yet, as admins see them. */
async function waitingEmails(vault: VaultSession): Promise<string[]> {
  const members = await api.get<Members>("/api/v1/passwords/members");
  return members.items
    .filter((member) => member.account === "registered" && !member.in_shared && member.email.toLowerCase() !== vault.email)
    .map((member) => member.email);
}

/**
 * Syncs the vault. The first admin to unlock creates the Shared organization.
 * A passwords admin who is a plain member of Shared becomes an admin of it, since they already hold its key.
 * So any of them can let waiting people in.
 */
async function loadVault(
  vault: VaultSession,
  status: PasswordsStatus,
  onStatusChange: () => void,
  toast: ReturnType<typeof useToast>,
): Promise<{ data: VaultData; waiting: string[] }> {
  let data = await vault.sync();
  let shared = data.organizations.find((org) => org.name === SHARED_ORG);
  if (status.can_admin && !status.shared_org_id && !shared) {
    await vault.createSharedOrganization();
    data = await vault.sync();
    shared = data.organizations.find((org) => org.name === SHARED_ORG);
    onStatusChange();
    toast({ message: "Created the Shared vault", tone: "ok" });
  }
  if (status.can_admin && shared && !canManage(shared)) {
    await api.post<PasswordsStatus>("/api/v1/passwords/shared-admin");
    data = await vault.sync();
    shared = data.organizations.find((org) => org.name === SHARED_ORG);
  }
  const waiting = status.can_admin && canManage(shared) ? await waitingEmails(vault) : [];
  return { data, waiting };
}

export function VaultView({
  vault,
  status,
  onStatusChange,
}: {
  vault: VaultSession;
  status: PasswordsStatus;
  onStatusChange: () => void;
}) {
  const toast = useToast();
  const loaded = useLoad(() => loadVault(vault, status, onStatusChange, toast), vault.userId);
  const data = loaded.data?.data ?? null;
  const waiting = loaded.data?.waiting ?? [];
  const [scope, setScope] = useState<Scope>("personal");
  const [query, setQuery] = useState("");
  const [collection, setCollection] = useState("");
  const [open, setOpen] = useState<Item | null>(null);
  const [editing, setEditing] = useState<Item | null>(null);
  const [generator, setGenerator] = useState(false);
  const [admitting, setAdmitting] = useState(false);
  const [access, setAccess] = useState(false);

  const shared = data?.organizations.find((org) => org.name === SHARED_ORG);
  const sharedId = shared?.id;
  const manage = status.can_admin && canManage(shared);

  useEffect(() => {
    const onActivity = () => touchVault();
    window.addEventListener("pointerdown", onActivity);
    window.addEventListener("keydown", onActivity);
    return () => {
      window.removeEventListener("pointerdown", onActivity);
      window.removeEventListener("keydown", onActivity);
    };
  }, []);

  const admit = async () => {
    if (!sharedId || !data) return;
    setAdmitting(true);
    try {
      const collections = data.collections.filter((c) => c.organizationId === sharedId).map((c) => c.id);
      const count = await vault.admit(sharedId, waiting, collections);
      toast({ message: count === 1 ? "Gave 1 person access to Shared" : `Gave ${count} people access to Shared`, tone: "ok" });
      loaded.reload();
    } catch (caught) {
      toast({ message: "Could not add people to Shared", hint: caught instanceof Error ? caught.message : undefined, tone: "error" });
    } finally {
      setAdmitting(false);
    }
  };

  const items = useMemo(() => {
    if (!data) return [];
    return data.items.filter(
      (item) =>
        (scope === "shared" ? item.organizationId === sharedId && sharedId !== undefined : item.organizationId === null) &&
        (!collection || item.collectionIds.includes(collection)) &&
        matches(item, query),
    );
  }, [data, scope, sharedId, collection, query]);

  const collections = data?.collections.filter((c) => c.organizationId === sharedId) ?? [];
  const counts = {
    personal: data?.items.filter((item) => item.organizationId === null).length ?? 0,
    shared: data?.items.filter((item) => item.organizationId === sharedId && sharedId !== undefined).length ?? 0,
  };

  /** Closes what is open and reloads; the forms call it once the vault took their change. */
  const saved = (done: string) => {
    toast({ message: done, tone: "ok" });
    setOpen(null);
    setEditing(null);
    loaded.reload();
  };

  const after = async (action: () => Promise<void>, done: string) => {
    try {
      await action();
      saved(done);
    } catch (caught) {
      toast({ message: "The vault refused the change", hint: caught instanceof Error ? caught.message : undefined, tone: "error" });
    }
  };

  const createCollection = useCallback<CreateCollection>(
    async (organizationId, name): Promise<Collection> => ({ id: await vault.createCollection(organizationId, name), organizationId, name }),
    [vault],
  );

  const newItem = () => {
    const item = emptyItem("login", scope === "shared" ? (sharedId ?? null) : null);
    setEditing({ ...item, collectionIds: item.organizationId ? [collection || collections[0]?.id || ""].filter(Boolean) : [] });
  };

  return (
    <section className="pw">
      <PageHeader
        title="Passwords"
        actions={
          <>
            <IconButton icon="key" label="Password generator" onClick={() => setGenerator(true)} />
            <BiometricSwitch email={vault.email} />
            {status.can_admin ? <IconButton icon="people" label="Access" onClick={() => setAccess(true)} /> : null}
            <IconButton icon="lock" label="Lock the vault" onClick={lockVault} />
            <Button variant="primary" icon="plus" onClick={newItem} disabled={scope === "shared" && !shared}>
              New item
            </Button>
          </>
        }
      />
      <Tabs
        label="Vaults"
        value={scope}
        onChange={(id) => {
          setScope(id as Scope);
          setCollection("");
        }}
        tabs={[
          { id: "personal", label: `My vault · ${counts.personal}` },
          { id: "shared", label: `Shared · ${counts.shared}` },
        ]}
      />
      <Toolbar>
        <SearchField value={query} onChange={setQuery} placeholder="Search items" />
        {scope === "shared" && collections.length > 1 ? (
          <Select
            aria-label="Collection"
            value={collection}
            onChange={setCollection}
            options={[{ value: "", label: "All collections" }, ...collections.map((c) => ({ value: c.id, label: c.name }))]}
          />
        ) : null}
        <Toolbar.Spacer />
        {scope === "shared" && manage && waiting.length > 0 ? (
          <>
            <StatusDot tone="warn" label={waiting.length === 1 ? "1 person waiting" : `${waiting.length} people waiting`} />
            <Button size="sm" busy={admitting} onClick={() => void admit()}>
              Give access
            </Button>
          </>
        ) : null}
      </Toolbar>
      {loaded.error && !data ? (
        <EmptyState icon="key" title="Could not load the vault" body={loaded.error.message} action={<Button onClick={loaded.reload}>Try again</Button>} />
      ) : !data ? (
        <Spinner />
      ) : scope === "shared" && !shared ? (
        <EmptyState
          icon="people"
          title={status.shared_org_id ? "You are not in Shared yet" : "There is no Shared vault yet"}
          body={status.shared_org_id ? "An admin gives you access the next time they open Passwords." : "It appears when an admin opens Passwords."}
        />
      ) : (
        <Table
          label={scope === "shared" ? "Shared items" : "My items"}
          rows={items}
          rowKey={(item) => item.id ?? item.name}
          onRowClick={setOpen}
          empty={
            <EmptyState
              icon="key"
              title={query ? "Nothing matches" : "No items yet"}
              body={query ? undefined : scope === "shared" ? "Items here are visible to everyone in Shared." : "Only you can open these."}
            />
          }
          columns={[
            {
              key: "name",
              header: "Name",
              render: (item) => (
                <span className="pw-name">
                  <span className="pw-item-icon" aria-hidden="true">
                    {item.kind === "note" ? <Icon name="doc" size={14} /> : (item.name.trim()[0] ?? "?").toUpperCase()}
                  </span>
                  <span className="pw-name__text">
                    <span>{item.name}</span>
                    {item.kind === "note" ? <span className="pw-muted">Secure note</span> : null}
                  </span>
                </span>
              ),
            },
            { key: "user", header: "Username", render: userCell },
            { key: "site", header: "Website", render: siteCell },
            {
              key: "copy",
              header: "",
              align: "right",
              width: 80,
              render: (item) =>
                item.kind === "login" ? (
                  <span className="pw-row-actions" onClick={(event) => event.stopPropagation()}>
                    <IconButton icon="user" size="sm" label="Copy username" disabled={!item.username} onClick={() => void copy(item.username, "username", toast)} />
                    <IconButton icon="copy" size="sm" label="Copy password" disabled={!item.password} onClick={() => void copy(item.password, "password", toast)} />
                  </span>
                ) : null,
            },
          ]}
        />
      )}
      {data && data.hidden > 0 ? (
        <p className="pw-muted pw-foot">
          {data.hidden === 1 ? "1 item" : `${data.hidden} items`} of other kinds (cards, identities, keys) stay hidden here.
        </p>
      ) : null}
      <ItemDetail
        item={open}
        shared={scope === "personal" ? shared : undefined}
        collections={collections}
        onClose={() => setOpen(null)}
        onEdit={(item) => {
          setOpen(null);
          setEditing(item);
        }}
        onDelete={(item) => void after(() => vault.remove(item), "Deleted")}
        onShare={async (item, target) => {
          await vault.share(item, target.organizationId, target.collectionIds);
          saved("Moved to Shared");
        }}
        createCollection={manage ? createCollection : undefined}
      />
      {editing ? (
        <ItemEditor
          key={editing.id ?? "new"}
          item={editing}
          collections={collections}
          onClose={() => setEditing(null)}
          onSave={async (item) => {
            await vault.save(item);
            saved(item.id ? "Saved" : "Added");
          }}
          createCollection={manage ? createCollection : undefined}
        />
      ) : null}
      <GeneratorDialog open={generator} onClose={() => setGenerator(false)} />
      {status.can_admin ? (
        <AccessDialog
          open={access}
          onClose={() => setAccess(false)}
          onChanged={() => {
            loaded.reload();
            onStatusChange();
          }}
        />
      ) : null}
    </section>
  );
}
