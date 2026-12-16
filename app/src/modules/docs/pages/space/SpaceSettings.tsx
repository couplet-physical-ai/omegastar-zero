// Space settings (space admins): name, description, emoji icon; archive (asks first) or bring back; delete (type the
// key to confirm). Saving is optimistic; a refusal comes back as words under the form.

import { useState } from "react";
import { Button, ConfirmDialog, Dialog, Field } from "../../host/ui";
import { asConnectError } from "../../host/connect";
import type { DocSpace } from "../../data/types";
import { focusFirstField, submitOnEnter } from "../home/kit";
import { deleteSpace, updateSpace } from "./spaceActions";

const words = (e: unknown) => asConnectError(e).message || "That didn't save. Try again.";

export function SpaceSettings({ space, onClose, onDeleted }: { space: DocSpace; onClose(): void; onDeleted(): void }) {
  const [name, setName] = useState(space.name);
  const [description, setDescription] = useState(space.description);
  const [icon, setIcon] = useState(space.icon ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState<"archive" | "delete" | null>(null);

  const save = async () => {
    if (!name.trim()) return setError("Give the space a name.");
    setBusy(true);
    try {
      await updateSpace(space.key, { name: name.trim(), description: description.trim(), icon: icon.trim() });
      onClose();
    } catch (e) {
      setError(words(e));
      setBusy(false);
    }
  };
  const archive = async () => {
    await updateSpace(space.key, { archived: !space.archived_at });
    setAsking(null);
    onClose();
  };

  const footer = (
    <>
      <Button onClick={onClose} disabled={busy}>Cancel</Button>
      <Button variant="primary" pending={busy} onClick={() => void save()}>Save</Button>
    </>
  );
  return (
    <>
      <Dialog open={!asking} title="Space settings" onClose={onClose} footer={footer}>
        <form className="dv-form" ref={focusFirstField} onSubmit={(e) => (e.preventDefault(), void save())} onKeyDown={(e) => submitOnEnter(e, () => void save())}>
          <Field label="Name" value={name} onChange={setName} required maxLength={120} />
          <Field label="Description" type="textarea" rows={3} value={description} onChange={setDescription} maxLength={500} />
          <Field label="Icon" value={icon} onChange={(v) => setIcon(v.slice(0, 8))} placeholder="📘" hint="One emoji. Leave it empty for none." maxLength={8} />
          {error && <p className="dv-form-error" role="alert">{error}</p>}
        </form>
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
      </Dialog>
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
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ok = typed.trim() === space.key;
  const go = async () => {
    if (!ok) return;
    setBusy(true);
    try {
      await deleteSpace(space.key);
      onDeleted();
    } catch (e) {
      setError(words(e));
      setBusy(false);
    }
  };
  const footer = (
    <>
      <Button onClick={onCancel} data-autofocus disabled={busy}>Cancel</Button>
      <Button variant="danger" pending={busy} disabled={!ok} onClick={() => void go()}>Delete space</Button>
    </>
  );
  return (
    <Dialog open role="alertdialog" title={`Delete ${space.name}?`} onClose={onCancel} footer={footer}>
      <p className="osui-modal-desc">The space and every page in it disappear for everyone. A super admin can restore it within 30 days.</p>
      <form onSubmit={(e) => (e.preventDefault(), void go())}>
        <Field label={`Type ${space.key} to confirm`} value={typed} onChange={setTyped} />
      </form>
      {error && <p className="dv-form-error" role="alert">{error}</p>}
    </Dialog>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
