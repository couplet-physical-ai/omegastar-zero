import { useState } from "react";

import { api } from "../../api/client";
import { Link } from "../../shell/router";
import { useLoad } from "../../shell/useLoad";
import { Button, FieldGroup, FormDialog, formKey, type FormRules, Icon, IconButton, type IconName, Skeleton, TextField, useForm, useToast } from "../../ui";
import { erpApi } from "./api";
import { firstRadio, LookupField, renameFields } from "./fields";
import { type LookupOption, errorText, useReturnFocus } from "./parts";
import { linkAddress } from "./rules";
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

interface LinkValues {
  kind: LinkKind;
  doc: LookupOption | null;
  address: string;
  title: string;
}

const KIND_CHOICE: Record<LinkKind, string> = { doc: "Docs page", task: "Task", chat: "Chat topic" };

/** A Docs page needs the page; a task or chat needs its pasted address and a title, as `links.ts` `checked` asks. */
const linkRules: FormRules<LinkValues> = {
  kind: { required: true, label: "Link a" },
  doc: { required: (values) => values.kind === "doc", label: "Page" },
  address: linkAddress(targetFromAddress),
  title: { required: (values) => values.kind !== "doc" },
};

function AddLink({ doctype, id, onClose, onAdded }: { doctype: DoctypeSlug; id: string; onClose: () => void; onAdded: (link: ErpLink) => void }) {
  useReturnFocus();
  const form = useForm({
    formKey: formKey("erp", "link", doctype, id),
    initial: { kind: "doc" as LinkKind, doc: null, address: "", title: "" },
    rules: linkRules,
    onSubmit: async (values: LinkValues) => {
      const target = values.kind === "doc" ? (values.doc?.id ?? "") : (targetFromAddress(values.kind, values.address) ?? "");
      const title = values.title.trim() || (values.kind === "doc" ? (values.doc?.label ?? "") : "");
      // The server calls both the page and the pasted address `target`.
      const field = values.kind === "doc" ? "doc" : "address";
      try {
        return await erpApi.addLink(doctype, id, { kind: values.kind, target, title });
      } catch (error) {
        throw renameFields(error, (name) => (name === "target" ? field : name));
      }
    },
    onSuccess: (link) => onAdded(link),
  });
  const { kind } = form.values;
  const choose = (next: LinkKind) => {
    form.set("kind", next);
    // A server error stays until its own field changes; a new kind asks for other fields, so it goes too.
    for (const name of ["doc", "address", "title"] as const) form.setError(name, null);
  };
  return (
    <FormDialog form={form} title={`Link to ${id}`} submit="Link" onClose={onClose} className="erp-form">
      <FieldGroup name="kind" label="Link a" className="erp-choice">
        {(field) =>
          (["doc", "task", "chat"] as const).map((value, index) => (
            <label key={value}>
              <input
                type="radio"
                name="kind"
                checked={kind === value}
                onChange={() => choose(value)}
                {...(index === 0 ? firstRadio(field) : {})}
              />
              {KIND_CHOICE[value]}
            </label>
          ))
        }
      </FieldGroup>
      {kind === "doc" ? (
        <LookupField
          name="doc"
          label="Page"
          search={searchDocs}
          placeholder="Search pages"
          onPick={(option) => {
            if (option) form.patch((values) => (values.title.trim() ? {} : { title: option.label }));
          }}
        />
      ) : (
        <TextField
          key={kind}
          name="address"
          label={kind === "task" ? "Task address" : "Chat topic address"}
          hint="Copy it from the address bar or the item's Copy link."
          autoComplete="off"
        />
      )}
      <TextField name="title" label="Title" />
    </FormDialog>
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
