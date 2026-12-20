import { type DragEvent, useId, useRef, useState } from "react";

import { Button, Dialog, Icon, Input, cx } from "../../ui";
import { MAX_PDF_BYTES, errorText, signApi } from "./api";
import { formatBytes } from "./format";
import { FieldMark } from "../../ui/form/mark";

export interface UploadDialogProps {
  kind: "document" | "template";
  onClose: () => void;
  onCreated: (id: string) => void;
}

const isPdf = (file: File) => file.type === "application/pdf" || /\.pdf$/i.test(file.name);

/** "New document" and "New template": pick or drop a PDF, name it, and create the draft. */
export function UploadDialog({ kind, onClose, onCreated }: UploadDialogProps) {
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const fileId = useId();
  const hintId = useId();
  const titleId = useId();

  const pick = (next: File | null | undefined) => {
    if (!next) return;
    if (!isPdf(next)) {
      setError(`${next.name} is not a PDF.`);
      return;
    }
    if (next.size > MAX_PDF_BYTES) {
      setError(`${next.name} is ${formatBytes(next.size)}; the limit is 20 MB.`);
      return;
    }
    setError(null);
    setFile(next);
    if (!title.trim()) setTitle(next.name.replace(/\.pdf$/i, ""));
  };

  const drop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setOver(false);
    pick(event.dataTransfer.files[0]);
  };

  const create = async () => {
    if (!file) {
      setError("Pick a PDF first.");
      input.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = kind === "document" ? await signApi.createDocument(file, title) : await signApi.createTemplate(file, title);
      onCreated(created.id);
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={kind === "document" ? "New document" : "New template"}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void create()}>
            Create and place fields
          </Button>
        </>
      }
    >
      <form
        className="sign-stack"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <div
          className={cx("sign-drop", over && "sign-drop--over")}
          onDragOver={(event) => {
            event.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={drop}
        >
          <Icon name="doc" size={20} />
          <label htmlFor={fileId} className="sign-drop__label">
            {file ? file.name : "Drop a PDF here, or choose one"}
            <FieldMark required />
          </label>
          <span className="sign-muted" id={hintId}>
            {file ? formatBytes(file.size) : "PDF, up to 20 MB"}
          </span>
          <input
            ref={input}
            id={fileId}
            className="sign-drop__input"
            type="file"
            accept="application/pdf,.pdf"
            aria-describedby={hintId}
            onChange={(event) => pick(event.target.files?.[0])}
          />
        </div>
        <div className="ui-field">
          <label className="ui-field__label" htmlFor={titleId}>
            Title
            <FieldMark required={false} />
          </label>
          <Input id={titleId} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="What recipients see" />
        </div>
        {error ? (
          <p className="sign-error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
