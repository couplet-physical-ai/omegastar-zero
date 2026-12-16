// Space settings (space admins): name, description, emoji icon; archive (asks first) or bring back; delete (type the
// key to confirm). Saving is optimistic; a refusal comes back on its field, or as words above the form.

import { useState } from "react";
import { formKey, useForm } from "../../../../ui";
import { ConfirmDialog, Field, FormDialog } from "../../host/ui";
import type { DocSpace } from "../../data/types";
import { spaceServerCodes, spaceSettingsRules, type SpaceSettingsValues } from "../../rules";
import { deleteSpace, updateSpace } from "./spaceActions";

export function SpaceSettings({ space, onClose, onDeleted }: { space: DocSpace; onClose(): void; onDeleted(): void }) {
  const [asking, setAsking] = useState<"archive" | "delete" | null>(null);
  const form = useForm({
    formKey: formKey("docs", "space-settings", space.key),
    initial: { name: space.name, description: space.description, icon: space.icon ?? "" },
    rules: spaceSettingsRules,
    serverCodes: spaceServerCodes,
    onSubmit: (v: SpaceSettingsValues) => updateSpace(space.key, { name: v.name.trim(), description: v.description.trim(), icon: v.icon.trim() }),
    onSuccess: () => onClose(),
  });
  const archive = async () => {
    await updateSpace(space.key, { archived: !space.archived_at });
    setAsking(null);
    onClose();
  };

  return (
    <>
      <FormDialog
        open={!asking}
        form={form}
        title="Space settings"
        submit="Save"
        onClose={onClose}
        formClassName="dv-form"
        after={
          <div className="dv-danger-zone">
            <p>{space.archived_at ? "Archived: only admins see it in the spaces list, and only admins can change it." : "Archiving keeps every page but takes the space out of people's lists. You can bring it back here."}</p>
            <div className="dv-row-actions">
              {space.archived_at ? (
                <button type="button" className="btn" onClick={() => setAsking("archive")}>Bring back</button>
              ) : (
                <button type="button" className="btn" onClick={() => setAsking("archive")}>Archive space</button>
              )}
              <button type="button" className="btn danger" onClick={() => setAsking("delete")}>Delete space</button>
            </div>
          </div>
        }
      >
        <Field name="name" label="Name" autoFocus />
        <Field name="description" label="Description" type="textarea" rows={3} />
        <Field name="icon" label="Icon" clean={(v) => v.slice(0, 8)} placeholder="📘" hint="One emoji. Leave it empty for none." />
      </FormDialog>
      <ConfirmDialog
        open={asking === "archive"}
        title={space.archived_at ? `Bring back ${space.name}?` : `Archive ${space.name}?`}
        message={space.archived_at ? "It shows in everyone's spaces list again, and people with edit access can change it." : "Its pages stay readable to the people who have access, but it leaves the spaces list and only admins can change it."}
        confirmLabel={space.archived_at ? "Bring back" : "Archive"}
        onConfirm={archive}
        onCancel={() => setAsking(null)}
      />
      {asking === "delete" && <DeleteSpace space={space} onCancel={() => setAsking(null)} onDeleted={onDeleted} />}
    </>
  );
}

/** Deleting asks for the space's key, typed (API: DELETE ?confirm=<key>). */
function DeleteSpace({ space, onCancel, onDeleted }: { space: DocSpace; onCancel(): void; onDeleted(): void }) {
  // No draft: a typed confirmation should never come back by itself.
  const form = useForm({
    formKey: null,
    initial: { confirm: "" },
    rules: { confirm: { label: "Confirmation", required: true, check: (v) => (typeof v === "string" && v.trim() === space.key ? null : `Type ${space.key} to confirm.`) } },
    onSubmit: () => deleteSpace(space.key),
    onSuccess: () => onDeleted(),
  });
  const ok = form.values.confirm.trim() === space.key;
  return (
    <FormDialog
      role="alertdialog"
      form={form}
      title={`Delete ${space.name}?`}
      description="The space and every page in it disappear for everyone. A super admin can restore it within 30 days."
      submit="Delete space"
      tone="danger"
      submitDisabled={!ok}
      onClose={onCancel}
    >
      <Field name="confirm" label={`Type ${space.key} to confirm`} />
    </FormDialog>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
