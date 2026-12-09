import { useState } from "react";
import { Button, Dialog, Input, Textarea } from "../../ui";
import { docsApi } from "./api";
import { errorMessage } from "./shared";
import type { Space } from "./types";

export function slugify(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
}

export function CreateSpaceDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (space: Space) => void }) {
  const [name, setName] = useState("");
  const [key, setKey] = useState("");
  const [keyEdited, setKeyEdited] = useState(false);
  const [description, setDescription] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const reset = () => {
    setName("");
    setKey("");
    setKeyEdited(false);
    setDescription("");
    setError("");
  };
  const close = () => { reset(); onClose(); };

  const submit = async () => {
    const safeKey = slugify(key);
    if (!name.trim() || !safeKey) {
      setError("Add a name and a URL-friendly key.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const space = await docsApi.createSpace({ key: safeKey, name: name.trim(), description: description.trim(), visibility: "everyone", members: [], groups: [] });
      reset();
      onCreated(space);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={close} title="Create a space" footer={<><Button onClick={close}>Cancel</Button><Button variant="primary" busy={busy} onClick={() => void submit()}>Create space</Button></>}>
      <div className="docs-form">
        <label className="docs-field"><span>Name</span><Input autoFocus value={name} placeholder="Team handbook" onChange={(event) => { setName(event.target.value); if (!keyEdited) setKey(slugify(event.target.value)); }} /></label>
        <label className="docs-field"><span>Key</span><Input value={key} placeholder="team-handbook" onChange={(event) => { setKey(event.target.value); setKeyEdited(true); }} /><small>Used in links; letters, numbers, and hyphens.</small></label>
        <label className="docs-field"><span>Description</span><Textarea rows={3} value={description} placeholder="What belongs in this space?" onChange={(event) => setDescription(event.target.value)} /></label>
        {error && <p className="docs-message docs-message--error" role="alert">{error}</p>}
      </div>
    </Dialog>
  );
}
