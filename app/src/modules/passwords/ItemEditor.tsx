import { useState } from "react";

import { Button, Checkbox, Dialog, Field, IconButton, Input, Select, Textarea, useToast } from "../../ui";
import { DEFAULT_OPTIONS, type GeneratorOptions, MAX_LENGTH, MIN_LENGTH, generatePassword } from "./generator";
import type { Collection, Item, ItemKind } from "./vault";
import { copy } from "./VaultView";

/** Adds or edits one item; mount it with a `key` per item so its fields start from that item. */
export function ItemEditor({
  item,
  collections,
  onClose,
  onSave,
}: {
  item: Item;
  collections: readonly Collection[];
  onClose: () => void;
  onSave: (item: Item) => Promise<void>;
}) {
  const [draft, setDraft] = useState<Item>(item);
  const [websites, setWebsites] = useState(() => item.uris.join("\n"));
  const [reveal, setReveal] = useState(item.id === null);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<Item>) => setDraft({ ...draft, ...patch });
  const orgCollections = collections.filter((c) => c.organizationId === draft.organizationId);
  const save = async () => {
    setBusy(true);
    const uris = websites
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const history =
      item.password && item.password !== draft.password
        ? [{ password: item.password, lastUsedDate: new Date().toISOString() }, ...draft.history].slice(0, 5)
        : draft.history;
    await onSave({ ...draft, uris, history });
    setBusy(false);
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={draft.id ? "Edit item" : draft.organizationId ? "New shared item" : "New item"}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={!draft.name.trim()} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="pw-form">
        {draft.id ? null : (
          <Field label="Kind">
            <Select
              value={draft.kind}
              onChange={(kind) => set({ kind: kind as ItemKind })}
              options={[
                { value: "login", label: "Login" },
                { value: "note", label: "Secure note" },
              ]}
            />
          </Field>
        )}
        <Field label="Name">
          <Input value={draft.name} onChange={(e) => set({ name: e.target.value })} autoFocus />
        </Field>
        {draft.kind === "login" ? (
          <>
            <Field label="Username">
              <Input value={draft.username} autoComplete="off" onChange={(e) => set({ username: e.target.value })} />
            </Field>
            <Field label="Password">
              {(id) => (
                <div className="pw-pair">
                  <Input
                    id={id}
                    mono
                    type={reveal ? "text" : "password"}
                    autoComplete="new-password"
                    value={draft.password}
                    onChange={(e) => set({ password: e.target.value })}
                  />
                  <Button variant="ghost" onClick={() => setReveal((value) => !value)}>
                    {reveal ? "Hide" : "Show"}
                  </Button>
                  <IconButton
                    icon="key"
                    label="Generate a password"
                    onClick={() => {
                      set({ password: generatePassword() });
                      setReveal(true);
                    }}
                  />
                </div>
              )}
            </Field>
            <Field label="Websites" hint="One per line.">
              <Textarea rows={2} value={websites} onChange={(e) => setWebsites(e.target.value)} placeholder="https://example.com" />
            </Field>
          </>
        ) : null}
        <Field label="Notes">
          <Textarea rows={draft.kind === "note" ? 8 : 3} value={draft.notes} onChange={(e) => set({ notes: e.target.value })} />
        </Field>
        {draft.organizationId && orgCollections.length > 0 ? (
          <Field label="Collection">
            <Select
              value={draft.collectionIds[0] ?? ""}
              onChange={(id) => set({ collectionIds: [id] })}
              options={orgCollections.map((c) => ({ value: c.id, label: c.name }))}
            />
          </Field>
        ) : null}
      </div>
    </Dialog>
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
