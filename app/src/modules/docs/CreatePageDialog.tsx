import { useEffect, useState } from "react";
import { Button, Dialog, Input, Select } from "../../ui";
import { docsApi } from "./api";
import { errorMessage } from "./shared";
import { EMPTY_DOC, type Page, type Template } from "./types";

export function CreatePageDialog({ open, spaceKey, parentId = null, onClose, onCreated }: {
  open: boolean;
  spaceKey: string;
  parentId?: string | null;
  onClose: () => void;
  onCreated: (page: Page) => void;
}) {
  const [title, setTitle] = useState("");
  const [templateId, setTemplateId] = useState("");
  const [templates, setTemplates] = useState<Template[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    docsApi.templates(spaceKey).then(setTemplates).catch(() => setTemplates([]));
  }, [open, spaceKey]);

  const reset = () => { setTitle(""); setTemplateId(""); setError(""); };
  const close = () => { reset(); onClose(); };

  const submit = async () => {
    if (!title.trim()) {
      setError("Give the page a title.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const page = templateId
        ? await docsApi.createFromTemplate(templateId, title.trim(), parentId)
        : await docsApi.createPage(spaceKey, { title: title.trim(), parent_id: parentId, content: EMPTY_DOC });
      reset();
      onCreated(page);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={close} title="New page" footer={<><Button onClick={close}>Cancel</Button><Button variant="primary" busy={busy} onClick={() => void submit()}>Create page</Button></>}>
      <div className="docs-form">
        <label className="docs-field"><span>Page title</span><Input autoFocus value={title} placeholder="Getting started" onChange={(event) => setTitle(event.target.value)} /></label>
        <label className="docs-field"><span>Start from a template</span>
          <Select value={templateId} onChange={setTemplateId} options={[{ value: "", label: "Blank page" }, ...templates.map((template) => ({ value: template.id, label: template.title }))]} />
        </label>
        {templateId && <p className="docs-help">{templates.find((template) => template.id === templateId)?.description}</p>}
        {error && <p className="docs-message docs-message--error" role="alert">{error}</p>}
      </div>
    </Dialog>
  );
}
