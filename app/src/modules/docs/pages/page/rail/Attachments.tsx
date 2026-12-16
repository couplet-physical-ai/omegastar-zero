// The files attached to the page: name (opens it), size, kind, who added it and when, a download link. Edit access
// uploads more (one at a time, said in words while it goes) and deletes one after asking.

import { memo, useRef, useState, type ChangeEvent } from "react";
import { Download, FileText, Image, Trash2, Upload } from "lucide-react";
import { Button, ConfirmDialog } from "../../../host/ui";
import { bytes, fileKind } from "../../../host/human";
import { asConnectError } from "../../../host/connect";
import { useDocsQuery } from "../../../data/hooks";
import { attachmentUrl, paths } from "../../../data/client";
import { cache, docs } from "../../../data/store";
import { atLeast, type Attachment, type ListOut, type Page } from "../../../data/types";
import { Ago, PopoverMark, personLabel, Skeleton } from "../../../shell/ui";
import { RailError } from "./words";
import { removeAttachment } from "./writes";

const MAX_UPLOAD = 64 << 20;

type Upload = { name: string; state: "busy" | "done" | "error"; detail?: string };

/** The file's bytes (Blob.arrayBuffer where there is one, else a FileReader). */
export function readBytes(file: Blob): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === "function") return file.arrayBuffer().then((b) => new Uint8Array(b));
  return new Promise((ok, fail) => {
    const r = new FileReader();
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- one handler owned by this element, as in the Folio source
    r.onload = () => ok(new Uint8Array(r.result as ArrayBuffer));
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- one handler owned by this element, as in the Folio source
    r.onerror = () => fail(r.error);
    r.readAsArrayBuffer(file);
  });
}

export function Attachments({ page }: { page: Page }) {
  const canEdit = atLeast(page.my_level, "edit");
  const q = useDocsQuery<ListOut<Attachment>>(paths.attachments(page.id));
  const [up, setUp] = useState<Upload | null>(null);
  const [doomed, setDoomed] = useState<Attachment | null>(null);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement | null>(null);
  const pick = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = [...(e.target.files ?? [])];
    e.target.value = "";
    for (const f of files) await uploadOne(page.id, f, setUp);
  };
  const remove = async () => {
    const a = doomed;
    setDoomed(null);
    if (!a) return;
    setError(null);
    await removeAttachment(page.id, a.id).catch((x) => setError(`Couldn't delete ${a.filename}. ${asConnectError(x).hint || "Try again."}`));
  };
  const items = q.data?.items ?? [];
  return (
    <div className="dx-files-box">
      {q.loading && <Skeleton rows={2} />}
      {!q.data && q.error && <RailError what="the attachments" retry={() => void q.refresh()} />}
      {q.data && !items.length && <p className="dx-rail-empty">No files attached.</p>}
      {items.length > 0 && (
        <ul className="dx-files" aria-label="Attached files">
          {items.map((a) => <FileRow key={a.id} a={a} onDelete={canEdit ? setDoomed : undefined} />)}
        </ul>
      )}
      {canEdit && (
        <div className="dx-upload">
          <input ref={input} type="file" multiple hidden onChange={(e) => void pick(e)} aria-hidden tabIndex={-1} />
          <Button size="sm" icon={<Upload size={14} />} disabled={up?.state === "busy"} onClick={() => input.current?.click()}>Upload a file</Button>
          {up && <span className={`dx-rail-note${up.state === "error" ? " dx-bad" : ""}`} role="status">{uploadWords(up)}</span>}
        </div>
      )}
      {error && <p className="dx-rail-note dx-bad" role="alert">{error}</p>}
      {doomed && <PopoverMark />}
      <ConfirmDialog
        open={!!doomed}
        title={`Delete ${doomed?.filename ?? "this file"}?`}
        message="Places on the page that show it will say the file is missing."
        confirmLabel="Delete"
        tone="danger"
        onConfirm={remove}
        onCancel={() => setDoomed(null)}
      />
    </div>
  );
}

async function uploadOne(pageId: string, f: File, say: (u: Upload) => void) {
  if (f.size > MAX_UPLOAD) return say({ name: f.name, state: "error", detail: "is larger than 64 MB" });
  say({ name: f.name, state: "busy", detail: bytes(f.size) });
  try {
    const a = await docs().upload(pageId, await readBytes(f), { name: f.name, type: f.type || "application/octet-stream" });
    cache.set<ListOut<Attachment>>(paths.attachments(pageId), (l) => (l ? { ...l, items: [a, ...l.items.filter((x) => x.id !== a.id)] } : l));
    cache.invalidate(paths.attachments(pageId));
    say({ name: f.name, state: "done" });
  } catch (e) {
    say({ name: f.name, state: "error", detail: asConnectError(e).message });
  }
}

const uploadWords = (u: Upload) =>
  u.state === "busy" ? `Uploading ${u.name} (${u.detail})…` : u.state === "done" ? `Uploaded ${u.name}` : `${u.name} didn't upload${u.detail ? `: ${u.detail}` : ""}`;

const FileRow = memo(function FileRow({ a, onDelete }: { a: Attachment; onDelete?(a: Attachment): void }) {
  const Icon = a.mime.startsWith("image/") ? Image : FileText;
  return (
    <li className="dx-file">
      <Icon size={15} className="dx-file-icon" aria-hidden />
      <div className="dx-file-main">
        <a className="dx-file-name" href={attachmentUrl(a.id)} target="_blank" rel="noopener noreferrer" title={a.filename}>{a.filename}</a>
        <span className="dx-file-meta">
          {bytes(a.size)} · {fileKind(a.mime, a.filename)} · {personLabel(a.created_by)} · <Ago ts={a.created_at} />
        </span>
      </div>
      <a className="btn ghost icon dx-file-act" href={attachmentUrl(a.id, true)} download={a.filename} aria-label={`Download ${a.filename}`} title="Download">
        <Download size={14} aria-hidden />
      </a>
      {onDelete && (
        <button type="button" className="btn ghost icon dx-file-act" aria-label={`Delete ${a.filename}`} title="Delete" onClick={() => onDelete(a)}>
          <Trash2 size={14} aria-hidden />
        </button>
      )}
    </li>
  );
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
