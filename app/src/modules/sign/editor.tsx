import { type ReactNode, type RefObject, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { Link, useRouter } from "../../shell/router";
import { useLoad } from "../../shell/useLoad";
import { Button, EmptyState, Icon, Skeleton, useToast } from "../../ui";
import { ApiError } from "../../api/client";
import { errorText, signApi } from "./api";
import { type Draft, type DraftField, type DraftRecipient, type SourceRecipient, fieldInputs, newKey, placeField, problems as findProblems, recipientInputs, savedIds, toDraft } from "./draft";
import { PageLayer, type PageLayerProps, fieldName } from "./fields";
import { fillsFields, plural } from "./format";
import { Palette, Properties, RecipientsPanel } from "./panel";
import { DocStatus, useSign } from "./parts";
import { paths } from "./routes";
import { SendDialog } from "./send";
import type { Field, FieldType, SignDocument, SigningOrder, Template } from "./types";
import { type PageSlotProps, PdfPages, usePdf } from "./viewer";

interface Subject {
  kind: "document" | "template";
  id: string;
  title: string;
  pageCount: number | null;
  recipients: SourceRecipient[];
  fields: Field[];
  order: SigningOrder;
}

interface EditorProps {
  subject: Subject;
  /** The PDF's bytes; without them the pages show as outlines. */
  load: (() => Promise<Uint8Array>) | null;
  back: { to: string; label: string };
  /** Writes recipients, then fields; answers what the server now has. */
  save: (draft: Draft) => Promise<Subject>;
  /** Shows a Send button that saves first, then calls this. */
  onSend?: () => void;
  status?: ReactNode;
}

/** Outline pages when there is no PDF to draw. */
function BlankPages({ count, title, overlay }: { count: number; title: string; overlay: (slot: PageSlotProps) => ReactNode }) {
  return (
    <div className="sign-pages">
      {Array.from({ length: count }, (_, index) => (
        <div key={index + 1} className="sign-sheet sign-sheet--blank" style={{ aspectRatio: "612 / 792" }} data-page={index + 1}>
          <span className="sign-sheet__number" role="img" aria-label={`${title}, page ${index + 1} of ${count}`}>
            Page {index + 1}
          </span>
          {overlay({ number: index + 1, width: 0 })}
        </div>
      ))}
    </div>
  );
}

/** The editor's width below which its grid has one column (sign.css, `.sign-editor__grid`). */
const SIDE_PANEL_MIN = 860;

/** Whether the element is narrower than `below`; follows resizes. False where ResizeObserver is missing. */
function useNarrow(ref: RefObject<HTMLElement | null>, below: number): boolean {
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === "undefined") return undefined;
    setNarrow(element.getBoundingClientRect().width < below);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setNarrow(entry.contentRect.width < below);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, below]);
  return narrow;
}

function Editor({ subject, load, back, save, onSend, status }: EditorProps) {
  const toast = useToast();
  const [draft, setDraft] = useState<Draft>(() => toDraft(subject.recipients, subject.fields, subject.order));
  const [dirty, setDirty] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [armed, setArmed] = useState<FieldType | null>(null);
  const [owner, setOwner] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showProblems, setShowProblems] = useState(false);
  const [said, setSaid] = useState("");
  const pagesRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // One column (a phone, a narrow window): the selected field's settings dock at the bottom of the pages, next
  // to the field. Opening above the pages would push the field out of view.
  const narrow = useNarrow(rootRef, SIDE_PANEL_MIN);
  const instructionsId = useId();
  const pdf = usePdf(load ?? (() => Promise.reject(new Error("no file"))), load ? `${subject.kind}/${subject.id}` : "none");

  const pageCount = (load ? pdf.file?.pageCount : null) ?? subject.pageCount ?? 1;
  const problems = findProblems(draft);
  const fillers = draft.recipients.filter((person) => fillsFields(person.role));
  const currentOwner = fillers.find((person) => person.key === owner)?.key ?? fillers[0]?.key ?? null;
  const selectedField = draft.fields.find((field) => field.key === selected) ?? null;

  const update = useCallback((change: (old: Draft) => Draft) => {
    setDraft(change);
    setDirty(true);
  }, []);

  useEffect(() => {
    if (!armed) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setArmed(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [armed]);

  const focusField = (key: string) =>
    setTimeout(() => pagesRef.current?.querySelector<HTMLElement>(`[data-field="${CSS.escape(key)}"]`)?.focus());

  const ownerOf = (field: DraftField) => draft.recipients.find((person) => person.key === field.recipient);

  const place = (type: FieldType, page: number, cx: number, cy: number) => {
    if (!currentOwner) return;
    const field = placeField(type, currentOwner, page, cx, cy);
    update((old) => ({ ...old, fields: [...old.fields, field] }));
    setArmed(null);
    setSelected(field.key);
    setSaid(`${fieldName(field, ownerOf(field) ?? draft.recipients.find((person) => person.key === currentOwner))} added.`);
    focusField(field.key);
  };

  const remove = (key: string) => {
    const field = draft.fields.find((entry) => entry.key === key);
    if (!field) return;
    const rest = draft.fields.filter((entry) => entry.key !== key);
    update((old) => ({ ...old, fields: old.fields.filter((entry) => entry.key !== key) }));
    setSelected(null);
    setSaid(`${fieldName(field, ownerOf(field))} deleted.`);
    const neighbour = rest.filter((entry) => entry.page === field.page).at(-1) ?? rest.at(-1);
    if (neighbour) focusField(neighbour.key);
    else setTimeout(() => pagesRef.current?.focus());
  };

  const change: PageLayerProps["onChange"] = (field, how) => {
    update((old) => ({ ...old, fields: old.fields.map((entry) => (entry.key === field.key ? field : entry)) }));
    if (how === "key") setSaid(`At ${Math.round(field.x)}%, ${Math.round(field.y)}%, ${Math.round(field.width)} by ${Math.round(field.height)}%.`);
  };

  const run = async (): Promise<Subject | null> => {
    if (!dirty) return subject;
    if (problems.length) {
      setShowProblems(true);
      setError(problems.length === 1 ? (problems[0]?.message ?? null) : `${problems.length} things need fixing before this can be saved.`);
      return null;
    }
    setSaving(true);
    setError(null);
    try {
      const saved = await save(draft);
      setDraft(toDraft(saved.recipients, saved.fields, saved.order));
      setDirty(false);
      setShowProblems(false);
      setSelected(null);
      toast({ message: "Saved", tone: "ok" });
      return saved;
    } catch (failure) {
      const fields = failure instanceof ApiError ? Object.values(failure.fields) : [];
      setError([errorText(failure), ...fields].join(" "));
      return null;
    } finally {
      setSaving(false);
    }
  };

  const overlay = ({ number }: PageSlotProps) => (
    <PageLayer
      page={number}
      fields={draft.fields.filter((field) => field.page === number)}
      recipients={draft.recipients}
      selected={selected}
      armed={currentOwner ? armed : null}
      instructionsId={instructionsId}
      onSelect={setSelected}
      onChange={change}
      onDelete={remove}
      onPlace={place}
    />
  );

  const addRecipient = () => {
    const person: DraftRecipient = { key: newKey("recipient"), id: null, name: "", email: "", role: "signer" };
    update((old) => ({ ...old, recipients: [...old.recipients, person] }));
    if (!currentOwner) setOwner(person.key);
  };

  const onRecipients = (next: DraftRecipient[]) => update((old) => ({ ...old, recipients: next }));
  const onOrder = (order: SigningOrder) => update((old) => ({ ...old, order }));

  return (
    <div className="sign-editor" ref={rootRef}>
      <header className="sign-detail__head">
        <Link to={back.to} className="sign-back">
          <Icon name="arrowLeft" size={14} />
          {back.label}
        </Link>
        <div className="sign-detail__title-row">
          <h1 className="sign-detail__title">{subject.title}</h1>
          {status}
        </div>
        <p className="sign-muted">
          {plural(draft.recipients.length, "recipient")} · {plural(draft.fields.length, "field")}
          {dirty ? " · unsaved changes" : ""}
        </p>
        <div className="sign-actions" role="group" aria-label="Editor actions">
          <Button variant={onSend ? "default" : "primary"} icon="check" busy={saving} disabled={!dirty} onClick={() => void run()}>
            Save
          </Button>
          {onSend ? (
            <Button variant="primary" icon="arrowRight" disabled={saving} onClick={() => void run().then((saved) => saved && onSend())}>
              Send
            </Button>
          ) : null}
        </div>
        {error ? (
          <p className="sign-error" role="alert">
            {error}
          </p>
        ) : null}
      </header>
      <div className="sign-editor__grid">
        <aside className="sign-panel" aria-label="Recipients and fields">
          <RecipientsPanel
            recipients={draft.recipients}
            order={draft.order}
            problems={showProblems ? problems : []}
            onRecipients={onRecipients}
            onOrder={onOrder}
            onAdd={addRecipient}
          />
          <Palette
            recipients={draft.recipients}
            owner={currentOwner}
            armed={armed}
            onOwner={setOwner}
            onArm={setArmed}
            onAdd={(type) => place(type, selectedField?.page ?? 1, 50, 50)}
          />
          {selectedField && !narrow ? (
            <Properties
              field={selectedField}
              recipients={draft.recipients}
              pageCount={pageCount}
              onChange={(field) => change(field, "move")}
              onDelete={() => remove(selectedField.key)}
            />
          ) : null}
          {showProblems && problems.some((problem) => problem.at === "fields") ? <p className="sign-error">{problems.find((problem) => problem.at === "fields")?.message}</p> : null}
        </aside>
        <section className="sign-editor__pages" aria-label={`Pages of ${subject.title}`} ref={pagesRef} tabIndex={-1}>
          <p className="sign-sr" id={instructionsId}>
            Arrow keys move the field, Shift with an arrow resizes it, Alt makes the steps finer, Delete removes it.
          </p>
          {load ? <PdfPages pdf={pdf} title={subject.title} overlay={overlay} /> : <BlankPages count={pageCount} title={subject.title} overlay={overlay} />}
          {selectedField && narrow ? (
            <div className="sign-dock">
              <Properties
                field={selectedField}
                recipients={draft.recipients}
                pageCount={pageCount}
                onChange={(field) => change(field, "move")}
                onDelete={() => remove(selectedField.key)}
                onDone={() => setSelected(null)}
              />
            </div>
          ) : null}
        </section>
      </div>
      <p className="sign-sr" role="status" aria-live="polite">
        {said}
      </p>
    </div>
  );
}

const fromDocument = (doc: SignDocument): Subject => ({
  kind: "document",
  id: doc.id,
  title: doc.title,
  pageCount: doc.page_count,
  recipients: doc.recipients,
  fields: doc.fields,
  order: doc.signing_order,
});

const fromTemplate = (template: Template): Subject => ({
  kind: "template",
  id: template.id,
  title: template.title,
  pageCount: template.page_count,
  recipients: template.recipients,
  fields: template.fields,
  order: template.signing_order,
});

function Loading({ error, retry, what }: { error: unknown; retry: () => void; what: string }) {
  if (error) {
    return (
      <div className="sign-error" role="alert">
        <span>
          The {what} could not be loaded. {errorText(error)}
        </span>
        <Button size="sm" onClick={retry}>
          Try again
        </Button>
      </div>
    );
  }
  return (
    <div className="sign-skeleton" aria-busy="true" aria-label={`Loading the ${what}`}>
      <Skeleton height={32} />
      <Skeleton height={240} />
    </div>
  );
}

/** `/sign/documents/<id>/edit`: recipients and field placement for a draft. */
export function DocumentEditor({ id }: { id: string }) {
  const { changed } = useSign();
  const { navigate } = useRouter();
  const loaded = useLoad(() => signApi.document(id), id);
  const [doc, setDoc] = useState<SignDocument | null>(null);
  const [sending, setSending] = useState<SignDocument | null>(null);
  const latest = useRef<SignDocument | null>(null);
  const current = doc?.id === id ? doc : (loaded.data ?? null);
  if (!current) return <Loading error={loaded.error} retry={loaded.reload} what="document" />;
  if (current.status !== "draft") {
    return (
      <EmptyState
        icon="lock"
        title="Only a draft can be edited"
        body="This document was sent, so its recipients and fields are fixed. Void it and start a new one to change them."
        action={<Link to={paths.document(id)}>Open the document</Link>}
      />
    );
  }
  const save = async (draft: Draft): Promise<Subject> => {
    if (draft.order !== current.signing_order) await signApi.updateDocument(id, { signing_order: draft.order });
    const withPeople = await signApi.setRecipients(id, recipientInputs(draft));
    const ids = savedIds(draft, withPeople.recipients, draft.order);
    const saved = await signApi.setFields(id, fieldInputs(draft, ids));
    latest.current = saved;
    setDoc(saved);
    changed();
    return fromDocument(saved);
  };
  return (
    <>
      <Editor
        key={current.id}
        subject={fromDocument(current)}
        load={() => signApi.file(id, "original")}
        back={{ to: paths.document(id), label: "Document" }}
        status={<DocStatus status={current.status} />}
        save={save}
        onSend={() => setSending(latest.current?.id === id ? latest.current : current)}
      />
      {sending ? (
        <SendDialog
          doc={sending}
          onClose={() => {
            const sent = latest.current?.status === "pending";
            setSending(null);
            if (sent) navigate(paths.document(id));
          }}
          onSent={(done) => {
            latest.current = done;
            changed();
          }}
        />
      ) : null}
    </>
  );
}

/** `/sign/templates/<id>/edit`: placeholder recipients and fields for a reusable template. */
export function TemplateEditor({ id }: { id: string }) {
  const { changed } = useSign();
  const loaded = useLoad(() => signApi.template(id), id);
  const [template, setTemplate] = useState<Template | null>(null);
  const current = template?.id === id ? template : (loaded.data ?? null);
  if (!current) return <Loading error={loaded.error} retry={loaded.reload} what="template" />;
  const save = async (draft: Draft): Promise<Subject> => {
    if (draft.order !== current.signing_order) await signApi.updateTemplate(id, { signing_order: draft.order });
    const withPeople = await signApi.setTemplateRecipients(id, recipientInputs(draft));
    const ids = savedIds(draft, withPeople.recipients, draft.order);
    const saved = await signApi.setTemplateFields(id, fieldInputs(draft, ids));
    setTemplate(saved);
    changed();
    return fromTemplate(saved);
  };
  return (
    <>
      <Editor key={current.id} subject={fromTemplate(current)} load={() => signApi.templateFile(id)} back={{ to: paths.template(id), label: "Template" }} save={save} />
      <p className="sign-muted sign-small sign-editor__note">Names and emails here are placeholders, filled in when the template is used.</p>
    </>
  );
}
