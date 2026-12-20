import { type ReactNode, useState } from "react";

import { Button, Drawer, fieldAria, type FieldBinding, FieldError, FieldLabel, formKey, FormStatus, IconButton, Select, SubmitButton, useForm, useToast } from "../../ui";
import { type CreateCollection, useCollectionCreator } from "./ItemEditor";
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

/** Moves a personal item to Shared, into the collection chosen; a refusal shows here and keeps the choice. */
function MoveToShared({
  item,
  shared,
  collections,
  createCollection,
  onShare,
  onCancel,
}: {
  item: Item;
  shared: Organization;
  collections: readonly Collection[];
  createCollection?: CreateCollection;
  onShare: (item: Item, target: ShareTarget) => Promise<void>;
  onCancel: () => void;
}) {
  const creator = useCollectionCreator(shared.id, createCollection);
  const form = useForm({
    formKey: formKey("passwords", "move", item.id),
    initial: { collectionId: collections[0]?.id ?? "" },
    onSubmit: (values: { collectionId: string }) =>
      onShare(item, { organizationId: shared.id, collectionIds: values.collectionId ? [values.collectionId] : [] }),
  });
  const field = form.field("collectionId");
  // The shared label, error and aria helpers take an untyped binding.
  const bound = field as unknown as FieldBinding;
  return (
    <form {...form.formProps} className="pw-foot-actions pw-move" aria-label="Move to Shared">
      <FormStatus form={form} />
      {collections.length > 1 || creator ? (
        <>
          <FieldLabel field={bound}>Collection</FieldLabel>
          <Select
            id={field.id}
            name={field.name}
            value={field.value}
            onChange={field.onChange}
            onBlur={field.onBlur}
            options={[...(field.value ? [] : [{ value: "", label: "No collection" }]), ...collections.map((c) => ({ value: c.id, label: c.name }))]}
            create={creator}
            {...fieldAria(bound)}
          />
          <FieldError field={bound} />
        </>
      ) : null}
      <SubmitButton size="sm" form={form}>
        Move to Shared
      </SubmitButton>
      <Button
        size="sm"
        disabled={form.submitting}
        onClick={() => {
          form.discard();
          onCancel();
        }}
      >
        Cancel
      </Button>
    </form>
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
  createCollection,
}: {
  item: Item | null;
  /** The Shared organization, when this item may move there. */
  shared: Organization | undefined;
  collections: readonly Collection[];
  onClose: () => void;
  onEdit: (item: Item) => void;
  onDelete: (item: Item) => void;
  /** Moves the item; a thrown error shows in the move form. */
  onShare: (item: Item, target: ShareTarget) => Promise<void>;
  createCollection?: CreateCollection;
}) {
  const toast = useToast();
  const [reveal, setReveal] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [moving, setMoving] = useState(false);
  // The panel stays mounted from item to item. Another item starts with its password hidden and nothing asked.
  // That holds from the first render that shows it, so one tap never deletes an item the question was not about.
  const [shownId, setShownId] = useState(item?.id);
  if (item?.id !== shownId) {
    setShownId(item?.id);
    setReveal(false);
    setConfirmDelete(false);
    setMoving(false);
  }
  const close = () => {
    setReveal(false);
    setConfirmDelete(false);
    setMoving(false);
    onClose();
  };
  const sharedCollections = collections.filter((c) => c.organizationId === shared?.id);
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
              <MoveToShared
                item={item}
                shared={shared}
                collections={sharedCollections}
                createCollection={createCollection}
                onShare={onShare}
                onCancel={() => setMoving(false)}
              />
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
