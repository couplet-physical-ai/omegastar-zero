import { type ReactNode, useState } from "react";

import { Button, Drawer, IconButton, Select, useToast } from "../../ui";
import type { Collection, Item, Organization } from "./vault";
import { copy, hostOf } from "./VaultView";

export interface ShareTarget {
  organizationId: string;
  collectionIds: string[];
}

function Row({ label, children, actions }: { label: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="pw-row">
      <div className="pw-row__label">{label}</div>
      <div className="pw-row__value">{children}</div>
      {actions ? <div className="pw-row__actions">{actions}</div> : null}
    </div>
  );
}

export function ItemDetail({
  item,
  shared,
  collections,
  onClose,
  onEdit,
  onDelete,
  onShare,
}: {
  item: Item | null;
  /** The Shared organization, when this item may move there. */
  shared: Organization | undefined;
  collections: readonly Collection[];
  onClose: () => void;
  onEdit: (item: Item) => void;
  onDelete: (item: Item) => void;
  onShare: (item: Item, target: ShareTarget) => void;
}) {
  const toast = useToast();
  const [reveal, setReveal] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [moving, setMoving] = useState(false);
  const [collection, setCollection] = useState("");
  const close = () => {
    setReveal(false);
    setConfirmDelete(false);
    setMoving(false);
    onClose();
  };
  const sharedCollections = collections.filter((c) => c.organizationId === shared?.id);
  const target = collection || sharedCollections[0]?.id || "";
  return (
    <Drawer
      open={item !== null}
      onClose={close}
      title={item?.name ?? ""}
      footer={
        item ? (
          <div className="pw-foot-actions">
            {confirmDelete ? (
              <>
                <span className="pw-muted">Delete for good?</span>
                <Button size="sm" variant="danger" onClick={() => onDelete(item)}>
                  Delete
                </Button>
                <Button size="sm" onClick={() => setConfirmDelete(false)}>
                  Keep
                </Button>
              </>
            ) : moving && shared ? (
              <>
                {sharedCollections.length > 1 ? (
                  <Select
                    aria-label="Collection"
                    value={target}
                    onChange={setCollection}
                    options={sharedCollections.map((c) => ({ value: c.id, label: c.name }))}
                  />
                ) : null}
                <Button size="sm" variant="primary" onClick={() => onShare(item, { organizationId: shared.id, collectionIds: target ? [target] : [] })}>
                  Move to Shared
                </Button>
                <Button size="sm" onClick={() => setMoving(false)}>
                  Cancel
                </Button>
              </>
            ) : (
              <>
                <Button size="sm" variant="primary" onClick={() => onEdit(item)}>
                  Edit
                </Button>
                {shared ? (
                  <Button size="sm" icon="people" onClick={() => setMoving(true)}>
                    Move to Shared
                  </Button>
                ) : null}
                <Button size="sm" variant="ghost" icon="trash" onClick={() => setConfirmDelete(true)}>
                  Delete
                </Button>
              </>
            )}
          </div>
        ) : null
      }
    >
      {item ? (
        <div className="pw-detail">
          {item.kind === "login" ? (
            <>
              <Row
                label="Username"
                actions={item.username ? <IconButton icon="copy" size="sm" label="Copy username" onClick={() => void copy(item.username, "username", toast)} /> : null}
              >
                {item.username || <span className="pw-muted">None</span>}
              </Row>
              <Row
                label="Password"
                actions={
                  item.password ? (
                    <>
                      <Button size="sm" variant="ghost" onClick={() => setReveal((value) => !value)}>
                        {reveal ? "Hide" : "Show"}
                      </Button>
                      <IconButton icon="copy" size="sm" label="Copy password" onClick={() => void copy(item.password, "password", toast)} />
                    </>
                  ) : null
                }
              >
                <span className="pw-mono">{item.password ? (reveal ? item.password : "••••••••••••") : ""}</span>
              </Row>
              {item.uris.map((uri, index) => (
                <Row
                  key={`${uri}-${index}`}
                  label={index === 0 ? "Website" : ""}
                  actions={<IconButton icon="copy" size="sm" label="Copy website" onClick={() => void copy(uri, "website", toast)} />}
                >
                  {/^https?:\/\//i.test(uri) ? (
                    <a href={uri} target="_blank" rel="noreferrer noopener">
                      {hostOf(uri)}
                    </a>
                  ) : (
                    uri
                  )}
                </Row>
              ))}
              {item.totp ? <Row label="Authenticator key">Stored</Row> : null}
            </>
          ) : null}
          {item.notes ? (
            <Row label="Notes" actions={<IconButton icon="copy" size="sm" label="Copy notes" onClick={() => void copy(item.notes, "notes", toast)} />}>
              <span className="pw-notes">{item.notes}</span>
            </Row>
          ) : null}
          {item.organizationId ? (
            <Row label="Collection">
              {collections
                .filter((c) => item.collectionIds.includes(c.id))
                .map((c) => c.name)
                .join(", ") || <span className="pw-muted">None</span>}
            </Row>
          ) : null}
        </div>
      ) : null}
    </Drawer>
  );
}
