import { useState } from "react";

import { api } from "../../api/client";
import { Link } from "../../shell/router";
import { useLoad } from "../../shell/useLoad";
import { Button, Dialog, Icon, IconButton, type IconName, Input, Skeleton, cx, useToast } from "../../ui";
import { erpApi } from "./api";
import { FieldBox } from "./forms";
import { AUTOFOCUS, type LookupOption, Lookup, errorText, useDialogFocus, useReturnFocus } from "./parts";
import type { DoctypeSlug, ErpLink, LinkKind } from "./types";

const KIND_ICON: Record<LinkKind, IconName> = { task: "task", chat: "chat", doc: "doc" };
const KIND_NAME: Record<LinkKind, string> = { task: "Task", chat: "Chat", doc: "Doc" };

/** Reads a pasted app address, or a bare path, as a task or chat target. */
export function targetFromAddress(kind: "task" | "chat", text: string): string | null {
  let path = text.trim();
  if (!path) return null;
  try {
    path = new URL(path, "http://app.invalid").pathname;
  } catch {
    return null;
  }
  const prefix = kind === "task" ? "/tasks/" : "/chat/";
  const at = path.indexOf(prefix);
  if (at < 0) return null;
  const rest = path.slice(at + prefix.length).replace(/\/+$/, "");
  if (!rest) return null;
  if (kind === "task") return decodeURIComponent(rest.split("/")[0] ?? "") || null;
  return decodeURIComponent(rest);
}

interface MentionHit {
  kind: string;
  id: string;
  label: string;
  detail: string | null;
}

async function searchDocs(query: string): Promise<LookupOption[]> {
  const found = await api.get<{ items: MentionHit[] }>("/api/v1/mentions/search", { q: query, kinds: "doc", limit: 20 });
  return found.items.map((hit) => ({ id: hit.id, label: hit.label, detail: hit.detail ?? undefined }));
}

function AddLink({ doctype, id, onClose, onAdded }: { doctype: DoctypeSlug; id: string; onClose: () => void; onAdded: (link: ErpLink) => void }) {
  const [kind, setKind] = useState<LinkKind>("doc");
  const [doc, setDoc] = useState<LookupOption | null>(null);
  const [address, setAddress] = useState("");
  const [title, setTitle] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useReturnFocus();
  useDialogFocus();
  const save = async () => {
    const found: Record<string, string> = {};
    let target: string | null = null;
    if (kind === "doc") {
      target = doc?.id ?? null;
      if (!target) found.target = "Choose a page.";
    } else {
      target = targetFromAddress(kind, address);
      if (!target) found.target = kind === "task" ? "Paste the address of a task, such as /tasks/…" : "Paste the address of a chat topic, such as /chat/…";
    }
    const name = title.trim() || (kind === "doc" ? (doc?.label ?? "") : "");
    if (!name) found.title = "Enter a title.";
    setErrors(found);
    setMessage(null);
    if (Object.keys(found).length || !target) return;
    setBusy(true);
    try {
      onAdded(await erpApi.addLink(doctype, id, { kind, target, title: name }));
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={busy ? () => undefined : onClose}
      title={`Link to ${id}`}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} type="submit" form="erp-add-link">
            Link
          </Button>
        </>
      }
    >
      <form
        id="erp-add-link"
        className="erp-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {message ? (
          <p className="erp-form-error" role="alert">
            {message}
          </p>
        ) : null}
        <fieldset className="erp-choice">
          <legend>Link a</legend>
          {(["doc", "task", "chat"] as const).map((value) => (
            <label key={value}>
              <input
                type="radio"
                name="erp-link-kind"
                checked={kind === value}
                {...(value === "doc" ? AUTOFOCUS : {})}
                onChange={() => {
                  setKind(value);
                  setErrors({});
                }}
              />
              {value === "doc" ? "Docs page" : value === "task" ? "Task" : "Chat topic"}
            </label>
          ))}
        </fieldset>
        {kind === "doc" ? (
          <FieldBox label="Page" error={errors.target}>
            {(props) => (
              <Lookup
                id={props.id}
                value={doc}
                onChange={(option) => {
                  setDoc(option);
                  if (option && !title.trim()) setTitle(option.label);
                }}
                search={searchDocs}
                placeholder="Search pages"
                invalid={Boolean(props["aria-invalid"])}
                describedBy={props["aria-describedby"]}
              />
            )}
          </FieldBox>
        ) : (
          <FieldBox label={kind === "task" ? "Task address" : "Chat topic address"} error={errors.target} hint="Copy it from the address bar or the item's Copy link.">
            {(props) => <Input {...props} value={address} onChange={(event) => setAddress(event.target.value)} className={cx(props["aria-invalid"] && "erp-invalid")} />}
          </FieldBox>
        )}
        <FieldBox label="Title" error={errors.title}>
          {(props) => <Input {...props} value={title} onChange={(event) => setTitle(event.target.value)} className={cx(props["aria-invalid"] && "erp-invalid")} />}
        </FieldBox>
      </form>
    </Dialog>
  );
}

/** The tasks, chats and pages linked to a document, with a way to link more. */
export function LinkedPanel({ doctype, id, canEdit }: { doctype: DoctypeSlug; id: string; canEdit: boolean }) {
  const toast = useToast();
  const loaded = useLoad(() => erpApi.links(doctype, id), `${doctype}/${id}`);
  const [adding, setAdding] = useState(false);
  const links = loaded.data?.items ?? [];
  const remove = async (link: ErpLink) => {
    try {
      await erpApi.removeLink(doctype, id, link.id);
      loaded.reload();
      toast({ message: `Unlinked ${link.title}`, tone: "ok" });
    } catch (error) {
      toast({ message: errorText(error), tone: "error" });
    }
  };
  const headingId = `erp-links-${doctype}`;
  return (
    <section className="erp-section" aria-labelledby={headingId}>
      <div className="erp-section__head">
        <h3 className="erp-section__title" id={headingId}>
          Linked here
        </h3>
        {canEdit ? (
          <Button size="sm" variant="ghost" icon="link" onClick={() => setAdding(true)}>
            Link
          </Button>
        ) : null}
      </div>
      {loaded.loading && !loaded.data ? (
        <div aria-busy="true">
          <Skeleton height={28} />
        </div>
      ) : loaded.error && !loaded.data ? (
        <p className="erp-muted" style={{ margin: 0 }}>
          Links could not be loaded. <button type="button" className="erp-inline-link" onClick={loaded.reload}>Try again</button>
        </p>
      ) : links.length === 0 ? (
        <p className="erp-muted" style={{ margin: 0 }}>
          No tasks, chats or pages yet.
        </p>
      ) : (
        <ul className="erp-links">
          {links.map((link) => (
            <li key={link.id} className="erp-link">
              <span className="erp-link__icon" aria-hidden="true">
                <Icon name={KIND_ICON[link.kind]} size={14} />
              </span>
              <span className="erp-link__text">
                <Link to={link.url} className="erp-link__title">
                  {link.title}
                </Link>
                <span className="erp-link__detail">{link.detail ?? KIND_NAME[link.kind]}</span>
              </span>
              {canEdit ? <IconButton icon="close" size="sm" label={`Unlink ${link.title}`} onClick={() => void remove(link)} /> : <span />}
            </li>
          ))}
        </ul>
      )}
      {adding ? (
        <AddLink
        doctype={doctype}
        id={id}
        onClose={() => setAdding(false)}
        onAdded={(link) => {
          setAdding(false);
          loaded.reload();
          toast({ message: `Linked ${link.title}`, tone: "ok" });
        }}
      />
      ) : null}
    </section>
  );
}
