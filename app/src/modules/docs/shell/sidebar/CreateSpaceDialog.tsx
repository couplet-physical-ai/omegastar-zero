// Create a space: a name, its key (suggested from the name until you change it; it can't change later) and what
// it's for. The server's refusals show in words on the field they're about. `spaceCreator` offers the same form as
// "Add new space…" at the end of every list of spaces a person picks from.

import { useMemo } from "react";
import { type CreateFormProps, type Creator, formKey, type SelectOption, useForm } from "../../../../ui";
import { Field, FormDialog } from "../../host/ui";
import { useSpaces } from "../../data/hooks";
import type { DocSpace } from "../../data/types";
import { spaceRules, type SpaceValues } from "../../rules";
import { createSpace } from "./spaceActions";
import { cleanKey, spaceError, suggestKey } from "./spaceKey";

export interface CreateSpaceDialogProps {
  /** What the new space's name starts as (typed into a list's find box). */
  initialName?: string;
  onClose(): void;
  onCreated(space: DocSpace): void;
}

export function CreateSpaceDialog({ initialName = "", onClose, onCreated }: CreateSpaceDialogProps) {
  const spaces = useSpaces();
  const taken = useMemo(() => new Set((spaces.data?.items ?? []).map((s) => s.key)), [spaces.data]);
  const rules = useMemo(() => spaceRules(taken), [taken]);
  const form = useForm({
    formKey: formKey("docs", "space", "new"),
    initial: { name: initialName, key: suggestKey(initialName, taken), keyEdited: false, description: "" },
    rules,
    // POST /spaces names key, name, description and icon in error.fields; `spaceError` words a taken or malformed key.
    onSubmit: async (v: SpaceValues) => {
      try {
        return await createSpace({ kind: "team", name: v.name.trim(), key: v.key, description: v.description.trim() || undefined });
      } catch (e) {
        throw spaceError(e, v.key);
      }
    },
    onSuccess: (space) => onCreated(space),
  });
  const { key } = form.values;
  const rename = (name: string) => form.patch((v) => (v.keyEdited ? { name } : { name, key: suggestKey(name, taken) }));
  return (
    <FormDialog form={form} title="Create a space" submit="Create space" onClose={onClose} className="docs-create-space" formClassName="docs-create-form">
      <Field name="name" label="Name" placeholder="Field operations" onValue={rename} autoFocus />
      <Field
        name="key"
        label="Key"
        clean={cleanKey}
        onValue={(v) => form.patch({ key: v, keyEdited: v !== "" })}
        hint={`Part of every link to this space, like docs/${key || "KEY"}. It can't change later.`}
      />
      <Field name="description" label="What it's for" type="textarea" rows={3} placeholder="Optional" />
    </FormDialog>
  );
}

function NewSpace({ initialText, onCreated, onClose }: CreateFormProps<SelectOption>) {
  return <CreateSpaceDialog initialName={initialText} onClose={onClose} onCreated={(s) => onCreated({ value: s.key, label: s.name })} />;
}

/** "Add new space…": creating a team space takes `docs:write` (`Caller::write` in `space_create`). */
export const spaceCreator: Creator<SelectOption> = { noun: "space", permission: "docs:write", Form: NewSpace };
