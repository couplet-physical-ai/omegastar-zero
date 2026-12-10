import { useEffect, useState } from "react";
import { Button, Dialog, Input, Textarea } from "../../ui";
import { docsApi } from "./api";
import { errorMessage, formatDate, LoadingState } from "./shared";
import type { Space, Template } from "./types";

/** Saves the open page as a template of its space. */
export function SaveTemplateDialog({ space, pageId, pageTitle, onClose, onSaved }: {
  space: Space;
  pageId: string;
  pageTitle: string;
  onClose: () => void;
  onSaved: (template: Template) => void;
}) {
  const [title, setTitle] = useState(pageTitle);
  const [description, setDescription] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!title.trim()) {
      setError("Give the template a name.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      onSaved(await docsApi.saveTemplate(space.key, { page_id: pageId, title: title.trim(), description: description.trim() }));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={onClose} title="Save as template" footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} onClick={() => void save()}>Save template</Button></>}>
      <form className="docs-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <p className="docs-help">New pages in {space.name} can start from a copy of this page.</p>
        <label className="docs-field"><span>Name</span><Input autoFocus value={title} onChange={(event) => setTitle(event.target.value)} /></label>
        <label className="docs-field"><span>Description</span><Textarea rows={2} value={description} placeholder="When to use it" onChange={(event) => setDescription(event.target.value)} /></label>
        {error ? <p className="docs-message docs-message--error" role="alert">{error}</p> : null}
      </form>
    </Dialog>
  );
}

function TemplateRow({ template, canEdit, onChanged, onDeleted }: {
  template: Template;
  canEdit: boolean;
  onChanged: (template: Template) => void;
  onDeleted: (id: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [title, setTitle] = useState(template.title);
  const [description, setDescription] = useState(template.description);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };
  const save = () => run(async () => {
    onChanged(await docsApi.updateTemplate(template.id, { title: title.trim(), description: description.trim() }));
    setEditing(false);
  });
  const remove = () => run(async () => {
    await docsApi.deleteTemplate(template.id);
    onDeleted(template.id);
  });
  if (editing) {
    return (
      <li className="docs-template is-editing">
        <form className="docs-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <label className="docs-field"><span>Name</span><Input autoFocus value={title} onChange={(event) => setTitle(event.target.value)} /></label>
          <label className="docs-field"><span>Description</span><Textarea rows={2} value={description} onChange={(event) => setDescription(event.target.value)} /></label>
          <div className="docs-template__actions">
            <Button size="sm" onClick={() => { setEditing(false); setTitle(template.title); setDescription(template.description); }}>Cancel</Button>
            <Button size="sm" variant="primary" type="submit" busy={busy} disabled={!title.trim()}>Save</Button>
          </div>
        </form>
        {error ? <p className="docs-message docs-message--error" role="alert">{error}</p> : null}
      </li>
    );
  }
  return (
    <li className="docs-template">
      <div className="docs-template__main">
        <strong>{template.title}</strong>
        <small>{template.description || "No description"} · {formatDate(template.created_at)}</small>
      </div>
      {canEdit ? (
        confirming ? (
          <div className="docs-template__actions">
            <span className="docs-help">Delete it? Pages made from it stay.</span>
            <Button size="sm" onClick={() => setConfirming(false)}>Keep</Button>
            <Button size="sm" variant="danger" busy={busy} onClick={() => void remove()}>Delete</Button>
          </div>
        ) : (
          <div className="docs-template__actions">
            <Button size="sm" onClick={() => setEditing(true)}>Rename</Button>
            <Button size="sm" onClick={() => setConfirming(true)}>Delete</Button>
          </div>
        )
      ) : null}
      {error ? <p className="docs-message docs-message--error" role="alert">{error}</p> : null}
    </li>
  );
}

/** The templates of a space: rename and delete them; new ones come from "Save as template" on a page. */
export function TemplatesDialog({ space, canEdit, onClose }: { space: Space; canEdit: boolean; onClose: () => void }) {
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    docsApi.templates(space.key).then(
      (items) => live && setTemplates(items),
      (failure: unknown) => live && setError(errorMessage(failure)),
    );
    return () => {
      live = false;
    };
  }, [space.key]);
  return (
    <Dialog open wide onClose={onClose} title={`Templates in ${space.name}`} footer={<Button onClick={onClose}>Close</Button>}>
      {error ? <p className="docs-message docs-message--error" role="alert">{error}</p> : templates === null ? <LoadingState label="Loading templates" /> : templates.length ? (
        <ul className="docs-templates">
          {templates.map((template) => (
            <TemplateRow
              key={template.id}
              template={template}
              canEdit={canEdit}
              onChanged={(changed) => setTemplates((all) => all?.map((entry) => (entry.id === changed.id ? changed : entry)) ?? null)}
              onDeleted={(id) => setTemplates((all) => all?.filter((entry) => entry.id !== id) ?? null)}
            />
          ))}
        </ul>
      ) : (
        <p className="docs-help">No templates yet. Open a page and choose <strong>Save as template</strong>; new pages can then start from it.</p>
      )}
    </Dialog>
  );
}
