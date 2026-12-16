import { useMemo, useState } from "react";

import {
  Button,
  Checkbox,
  type CreateFormProps,
  type Creator,
  Dialog,
  Field,
  FormDialog,
  FormField,
  formKey,
  IconButton,
  Input,
  SelectField,
  type SelectOption,
  TextAreaField,
  TextField,
  useForm,
  useToast,
} from "../../ui";
import { DEFAULT_OPTIONS, type GeneratorOptions, MAX_LENGTH, MIN_LENGTH, generatePassword } from "./generator";
import { collectionRules, ITEM_SECRETS, itemRules, type ItemValues } from "./rules";
import type { Collection, Item } from "./vault";
import { copy } from "./VaultView";

/** Makes a collection in the item's organization; only people who manage Shared get one. */
export type CreateCollection = (organizationId: string, name: string) => Promise<Collection>;

function NewCollection({ initialText, onCreated, onClose, organizationId, create }: CreateFormProps<SelectOption> & { organizationId: string; create: CreateCollection }) {
  const form = useForm({
    formKey: formKey("passwords", "collection", "new"),
    initial: { name: initialText },
    rules: collectionRules,
    onSubmit: (values: { name: string }) => create(organizationId, values.name.trim()),
    onSuccess: (collection) => onCreated({ value: collection.id, label: collection.name }),
  });
  return (
    <FormDialog form={form} title="New collection" submit="Create collection" onClose={onClose}>
      <TextField name="name" label="Name" autoFocus />
    </FormDialog>
  );
}

/** "Add new collection…" for an organization's collection lists. */
export function useCollectionCreator(organizationId: string | null | undefined, create: CreateCollection | undefined): Creator<SelectOption> | undefined {
  return useMemo(() => {
    if (!organizationId || !create) return undefined;
    const InOrganization = (props: CreateFormProps<SelectOption>) => <NewCollection {...props} organizationId={organizationId} create={create} />;
    return { noun: "collection", permission: "passwords:admin", Form: InOrganization };
  }, [organizationId, create]);
}

const valuesOf = (item: Item): ItemValues => ({
  kind: item.kind,
  name: item.name,
  username: item.username,
  password: item.password,
  websites: item.uris.join("\n"),
  notes: item.notes,
  collectionId: item.collectionIds[0] ?? "",
});

/** Adds or edits one item; mount it with a `key` per item so its fields start from that item. */
export function ItemEditor({
  item,
  collections,
  onClose,
  onSave,
  createCollection,
}: {
  item: Item;
  collections: readonly Collection[];
  onClose: () => void;
  /** Saves the item; a thrown error shows on the form and keeps what was typed. */
  onSave: (item: Item) => Promise<void>;
  createCollection?: CreateCollection;
}) {
  const [reveal, setReveal] = useState(item.id === null);
  const [added, setAdded] = useState<Collection[]>([]);
  const creator = useCollectionCreator(item.organizationId, createCollection);
  const form = useForm({
    formKey: formKey("passwords", item.organizationId ? "shared-item" : "item", item.id ?? "new"),
    initial: valuesOf(item),
    rules: itemRules,
    secret: ITEM_SECRETS,
    onSubmit: (values: ItemValues) => {
      const uris = values.websites
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      const history =
        item.password && item.password !== values.password
          ? [{ password: item.password, lastUsedDate: new Date().toISOString() }, ...item.history].slice(0, 5)
          : item.history;
      const collectionIds = values.collectionId && values.collectionId !== (item.collectionIds[0] ?? "") ? [values.collectionId] : item.collectionIds;
      return onSave({
        ...item,
        kind: values.kind,
        name: values.name,
        username: values.username,
        password: values.password,
        notes: values.notes,
        uris,
        history,
        collectionIds,
      });
    },
  });
  const { kind } = form.values;
  const orgCollections = [...collections, ...added].filter((c) => c.organizationId === item.organizationId);
  const collectionOptions = [
    ...(form.values.collectionId ? [] : [{ value: "", label: "No collection" }]),
    ...orgCollections.map((c) => ({ value: c.id, label: c.name })),
  ];
  return (
    <FormDialog
      form={form}
      className="pw-form"
      title={item.id ? "Edit item" : item.organizationId ? "New shared item" : "New item"}
      submit="Save"
      onClose={onClose}
    >
      {item.id ? null : (
        <SelectField
          name="kind"
          label="Kind"
          options={[
            { value: "login", label: "Login" },
            { value: "note", label: "Secure note" },
          ]}
        />
      )}
      <TextField name="name" label="Name" autoFocus />
      {kind === "login" ? (
        <>
          <TextField name="username" label="Username" autoComplete="off" />
          <FormField name="password" label="Password" secret>
            {(field) => (
              <div className="pw-pair">
                <Input
                  id={field.id}
                  name={field.name}
                  mono
                  type={reveal ? "text" : "password"}
                  autoComplete="new-password"
                  spellCheck={false}
                  value={String(field.value ?? "")}
                  onChange={(event) => field.onChange(event.target.value)}
                  onBlur={field.onBlur}
                  aria-invalid={field.error ? true : undefined}
                  aria-describedby={field.describedBy}
                />
                <Button variant="ghost" onClick={() => setReveal((value) => !value)}>
                  {reveal ? "Hide" : "Show"}
                </Button>
                <IconButton
                  icon="key"
                  label="Generate a password"
                  onClick={() => {
                    field.onChange(generatePassword());
                    setReveal(true);
                  }}
                />
              </div>
            )}
          </FormField>
          <TextAreaField name="websites" label="Websites" hint="One per line." rows={2} placeholder="https://example.com" />
        </>
      ) : null}
      <TextAreaField name="notes" label="Notes" rows={kind === "note" ? 8 : 3} />
      {item.organizationId && (orgCollections.length > 0 || creator) ? (
        <SelectField
          name="collectionId"
          label="Collection"
          options={collectionOptions}
          create={creator}
          onCreated={(option) => setAdded((all) => [...all, { id: option.value, name: option.label, organizationId: item.organizationId ?? "" }])}
        />
      ) : null}
    </FormDialog>
  );
}

export function GeneratorDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const toast = useToast();
  const [options, setOptions] = useState<GeneratorOptions>(DEFAULT_OPTIONS);
  const [value, setValue] = useState(() => generatePassword(DEFAULT_OPTIONS));
  const update = (patch: Partial<GeneratorOptions>) => {
    const next = { ...options, ...patch };
    setOptions(next);
    setValue(generatePassword(next));
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Password generator"
      footer={
        <>
          <Button onClick={() => setValue(generatePassword(options))}>New password</Button>
          <Button variant="primary" icon="copy" onClick={() => void copy(value, "password", toast)}>
            Copy
          </Button>
        </>
      }
    >
      <div className="pw-form">
        <output className="pw-generated pw-mono" aria-live="polite">
          {value}
        </output>
        <Field label={`Length ${options.length}`}>
          <input
            type="range"
            min={MIN_LENGTH}
            max={64}
            value={Math.min(options.length, MAX_LENGTH)}
            onChange={(e) => update({ length: Number(e.target.value) })}
          />
        </Field>
        <div className="pw-checks">
          <Checkbox label="a-z" checked={options.lower} onChange={(lower) => update({ lower })} />
          <Checkbox label="A-Z" checked={options.upper} onChange={(upper) => update({ upper })} />
          <Checkbox label="0-9" checked={options.digits} onChange={(digits) => update({ digits })} />
          <Checkbox label="!@#$" checked={options.symbols} onChange={(symbols) => update({ symbols })} />
        </div>
      </div>
    </Dialog>
  );
}
