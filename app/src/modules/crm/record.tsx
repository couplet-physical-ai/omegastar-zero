import { useEffect, useState, type FormEvent } from "react";

import { ApiError } from "../../api/client";
import { useSession } from "../../shell/session";
import { useLoad } from "../../shell/useLoad";
import { lookupPerson, type PersonRef } from "../../shared/people";
import { Avatar, Button, Dialog, Drawer, EmptyState, Field, IconButton, Input, PeoplePicker, Select, Skeleton, Textarea, holds, useToast } from "../../ui";
import { formatDateTime } from "../erp/format";
import { STAGES, STAGE_LABEL, crm, errorText, money, personName, type Company, type Deal, type Kind, type Note, type Person } from "./api";
import { RecordPicker } from "./picker";

type Values = Record<string, string>;
interface FieldDef {
  key: string;
  label: string;
  type?: "text" | "email" | "tel" | "amount" | "date" | "stage" | "company" | "person" | "owner";
  required?: boolean;
}

const FIELDS: Record<Kind, FieldDef[]> = {
  companies: [
    { key: "name", label: "Name", required: true },
    { key: "domain", label: "Domain" },
    { key: "owner_id", label: "Owner", type: "owner" },
  ],
  people: [
    { key: "first_name", label: "First name", required: true },
    { key: "last_name", label: "Last name" },
    { key: "email", label: "Email", type: "email" },
    { key: "phone", label: "Phone", type: "tel" },
    { key: "job_title", label: "Job title" },
    { key: "company_id", label: "Company", type: "company" },
  ],
  deals: [
    { key: "name", label: "Name", required: true },
    { key: "stage", label: "Stage", type: "stage" },
    { key: "amount", label: "Amount", type: "amount" },
    { key: "currency", label: "Currency" },
    { key: "close_date", label: "Close date", type: "date" },
    { key: "company_id", label: "Company", type: "company" },
    { key: "person_id", label: "Contact", type: "person" },
    { key: "owner_id", label: "Owner", type: "owner" },
  ],
};

export const NOUN: Record<Kind, string> = { companies: "company", people: "person", deals: "deal" };

/** Whether the signed-in person may change CRM records; people with only crm:read get no add, edit or delete controls. */
export function useCanWrite(): boolean {
  const { me } = useSession();
  return holds(me.permissions, me.roles, "crm:write");
}

export type AnyRecord = Company | Person | Deal;

export const recordTitle = (kind: Kind, r: AnyRecord) => (kind === "people" ? personName(r as Person) || "Unnamed person" : (r as Company | Deal).name || `Unnamed ${NOUN[kind]}`);

/** The form values of a record, or of a new one; a new record is owned by `me`, the person who adds it. */
function valuesOf(kind: Kind, r: AnyRecord | null, me = ""): Values {
  const out: Values = {};
  for (const f of FIELDS[kind]) {
    const v = r ? (r as unknown as Record<string, unknown>)[f.key] : undefined;
    out[f.key] = v === null || v === undefined ? (f.key === "stage" ? "new" : f.key === "currency" && !r ? "USD" : f.type === "owner" && !r ? me : "") : String(v);
  }
  return out;
}

/** The owner of a record as a small avatar and name, looked up in People. Nothing shows until the name is known. */
export function OwnerName({ id }: { id: string | null | undefined }) {
  const [person, setPerson] = useState<PersonRef | null>(null);
  useEffect(() => {
    let live = true;
    if (id) void lookupPerson(id).then((found) => live && setPerson(found));
    return () => {
      live = false;
    };
  }, [id]);
  if (!id || person?.id !== id) return null;
  return (
    <span className="crm-owner" aria-label={`Owner: ${person.name}`}>
      <Avatar name={person.name} src={person.photo_url} size={18} />
      <span className="crm-owner__name">{person.name}</span>
    </span>
  );
}

/** The owner filter of a list or the board: the shared people picker, any owner when empty. */
export function OwnerFilter({ value, onChange }: { value: string; onChange: (owner: string) => void }) {
  return (
    <div className="crm-owner-filter">
      <PeoplePicker label="Filter by owner" multiple={false} placeholder="Any owner" value={value ? [value] : []} onChange={(next) => onChange(next.at(-1) ?? "")} />
    </div>
  );
}

const AMOUNT = /^\d+(\.\d+)?$/;

/** The fields the form can refuse before asking the server: an amount that is not a plain number. */
function refusals(kind: Kind, values: Values): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of FIELDS[kind]) {
    const raw = values[f.key]?.trim() ?? "";
    if (f.type === "amount" && raw !== "" && !AMOUNT.test(raw)) out[f.key] = "Enter the amount as a number, such as 1200.50.";
  }
  return out;
}

/** The form values as a request body. A blank optional field is null (it clears on PATCH); unchanged fields are left out of a PATCH. */
function bodyOf(kind: Kind, values: Values, was: Values | null): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of FIELDS[kind]) {
    const raw = values[f.key]?.trim() ?? "";
    if (was && was[f.key] === values[f.key]) continue;
    if (f.type === "amount") out[f.key] = raw === "" ? null : Number(raw);
    else if (f.required || f.key === "last_name") out[f.key] = raw;
    else out[f.key] = raw === "" ? null : raw;
  }
  if (!was && kind === "people" && out.last_name === undefined) out.last_name = "";
  return out;
}

/** The field each kind keeps unique in the engine, and what to say on it when another record holds the value. */
const UNIQUE: Partial<Record<Kind, [string, string]>> = {
  companies: ["domain", "Another company has this domain."],
  people: ["email", "Another person has this email."],
};

/**
 * The server's refusal of one or more fields, shown on those fields.
 * A conflict on a company or a person means another record holds its domain or email.
 * That is shown on the field too. Anything else is a toast.
 */
function useFailure(kind: Kind) {
  const toast = useToast();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const fail = (e: unknown) => {
    const unique = UNIQUE[kind];
    if (e instanceof ApiError && Object.keys(e.fields).length > 0) setErrors(e.fields);
    else if (e instanceof ApiError && e.status === 409 && unique) setErrors({ [unique[0]]: unique[1] });
    else toast({ message: "That did not work", hint: errorText(e), tone: "error" });
  };
  return { errors, fail, show: setErrors, clear: () => setErrors({}) };
}

function RecordFields({ kind, values, set, errors, readOnly = false }: { kind: Kind; values: Values; set: (key: string, value: string) => void; errors: Record<string, string>; readOnly?: boolean }) {
  const fields = FIELDS[kind];
  return (
    <>
      {fields.map((f) =>
        f.type === "owner" ? (
          // The label points at the picker's search field, so a click on it never reaches a chip's remove button.
          <Field key={f.key} label={f.label} error={errors[f.key]} required={false}>
            {(id) => (
              <PeoplePicker
                id={id}
                label={f.label}
                multiple={false}
                placeholder="Nobody"
                disabled={readOnly}
                invalid={errors[f.key] !== undefined}
                value={values[f.key] ? [values[f.key] as string] : []}
                onChange={(next) => set(f.key, next.at(-1) ?? "")}
              />
            )}
          </Field>
        ) : (
          <Field key={f.key} label={f.label} error={errors[f.key]} required={f.required === true}>
            {f.type === "stage" ? (
              <Select aria-label={f.label} value={values[f.key]} options={STAGES} onChange={(v) => set(f.key, v)} />
            ) : f.type === "company" || f.type === "person" ? (
              <RecordPicker kind={f.type === "company" ? "companies" : "people"} label={f.label} value={values[f.key] ?? ""} onChange={(v) => set(f.key, v)} />
            ) : f.type === "date" ? (
              <span className="crm-date">
                <Input aria-label={f.label} type="date" data-empty={values[f.key] ? undefined : ""} value={values[f.key]} onChange={(e) => set(f.key, e.target.value)} />
                {values[f.key] ? null : <span className="crm-date__empty">Not set</span>}
              </span>
            ) : (
              <Input
                aria-label={f.label}
                // An amount is text with a decimal keypad (no spinner arrows, no locale guessing), as in Expenses.
                type={f.type === "amount" ? "text" : (f.type ?? "text")}
                inputMode={f.type === "amount" ? "decimal" : undefined}
                placeholder={f.type === "amount" ? "0.00" : undefined}
                required={f.required}
                value={values[f.key]}
                onChange={(e) => set(f.key, e.target.value)}
              />
            )}
          </Field>
        ),
      )}
    </>
  );
}

/** The add form: a dialog that creates one record of `kind`. */
export function CreateDialog({ kind, onClose, onSaved }: { kind: Kind; onClose: () => void; onSaved: (r: AnyRecord) => void }) {
  const failure = useFailure(kind);
  const toast = useToast();
  const { me } = useSession();
  const [values, setValues] = useState<Values>(() => valuesOf(kind, null, me.id));
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    const refused = refusals(kind, values);
    if (Object.keys(refused).length > 0) return failure.show(refused);
    setBusy(true);
    failure.clear();
    try {
      const made = await crm.create(kind, bodyOf(kind, values, null));
      toast({ message: `${recordTitle(kind, made)} added`, tone: "ok" });
      onSaved(made);
    } catch (e) {
      failure.fail(e);
    } finally {
      setBusy(false);
    }
  }
  const formId = `crm-create-${kind}`;
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Add ${NOUN[kind]}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form={formId} disabled={busy}>
            Add
          </Button>
        </>
      }
    >
      <form id={formId} className="crm-form" onSubmit={(e) => void submit(e)}>
        <RecordFields kind={kind} values={values} errors={failure.errors} set={(key, value) => setValues((v) => ({ ...v, [key]: value }))} />
      </form>
    </Dialog>
  );
}

function Notes({ kind, id }: { kind: Kind; id: string }) {
  const toast = useToast();
  const canWrite = useCanWrite();
  const notes = useLoad(() => crm.notes(kind, id), `notes:${kind}:${id}`);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<Note | null>(null);
  async function add(event: FormEvent) {
    event.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    try {
      await crm.addNote(kind, id, text.trim());
      setText("");
      notes.reload();
    } catch (e) {
      toast({ message: "That did not work", hint: errorText(e), tone: "error" });
    } finally {
      setBusy(false);
    }
  }
  async function remove(note: Note) {
    setAsking(null);
    try {
      await crm.remove("notes", note.id);
      notes.reload();
    } catch (e) {
      toast({ message: "That did not work", hint: errorText(e), tone: "error" });
    }
  }
  const items = notes.data?.items ?? [];
  return (
    <section className="crm-notes" aria-label="Notes">
      <h3 className="crm-subhead">Notes</h3>
      {notes.loading && !notes.data ? (
        <LoadingRows label="Loading notes" rows={2} height={20} />
      ) : notes.error ? (
        <p className="crm-muted">Notes could not be loaded. {errorText(notes.error)}</p>
      ) : items.length === 0 ? (
        <p className="crm-muted">{canWrite ? "No notes yet. Write one below." : "No notes yet."}</p>
      ) : (
        <ul className="crm-note-list">
          {items.map((n) => (
            <li key={n.id} className="crm-note">
              <div className="crm-note__text">
                {n.title ? <span className="crm-note__title">{n.title}</span> : null}
                <span>{n.body}</span>
                <span className="crm-muted">{formatDateTime(n.created_at)}</span>
              </div>
              {canWrite ? <IconButton icon="trash" label="Delete note" size="sm" onClick={() => setAsking(n)} /> : null}
            </li>
          ))}
        </ul>
      )}
      {canWrite ? (
      <form className="crm-form" onSubmit={(e) => void add(e)}>
        <Field label="New note">
          <Textarea aria-label="New note" rows={3} value={text} onChange={(e) => setText(e.target.value)} />
        </Field>
        <div className="crm-actions">
          <Button type="submit" disabled={busy || !text.trim()}>
            Add note
          </Button>
        </div>
      </form>
      ) : null}
      <Dialog
        open={asking !== null}
        onClose={() => setAsking(null)}
        role="alertdialog"
        title="Delete this note?"
        description="It is removed for everyone. This cannot be undone."
        footer={
          <>
            <Button onClick={() => setAsking(null)}>Cancel</Button>
            <Button variant="danger" onClick={() => asking && void remove(asking)}>
              Delete
            </Button>
          </>
        }
      >
        <p className="crm-note__preview">{asking?.body}</p>
      </Dialog>
    </section>
  );
}

/** How many related people or deals a panel lists. */
const RELATED = 50;

/** Says when a related list holds more than the panel shows. */
const more = (page: { next_cursor: string | null } | null | undefined) =>
  page?.next_cursor ? <p className="crm-muted">Showing the first {RELATED}.</p> : null;

/** What belongs to a company (its people and deals) or a person (deals they are the contact of), read only. */
function Related({ kind, id }: { kind: Kind; id: string }) {
  const wantPeople = kind === "companies";
  const key = kind === "companies" ? "company_id" : "person_id";
  // The server narrows each list to this record, so the panel is right however large the CRM is.
  const people = useLoad(() => (wantPeople ? crm.list("people", { company_id: id, limit: RELATED }) : Promise.resolve(null)), `related-people:${kind}:${id}`);
  const deals = useLoad(() => (kind === "deals" ? Promise.resolve(null) : crm.list("deals", { [key]: id, limit: RELATED })), `related-deals:${kind}:${id}`);
  if (kind === "deals") return null;
  const theirPeople = people.data?.items ?? [];
  const theirDeals = deals.data?.items ?? [];
  return (
    <section className="crm-related" aria-label="Related">
      {wantPeople ? (
        <>
          <h3 className="crm-subhead">People</h3>
          {people.loading && !people.data ? (
            <Skeleton height={20} />
          ) : people.error ? (
            <p className="crm-muted">People could not be loaded. {errorText(people.error)}</p>
          ) : theirPeople.length === 0 ? (
            <p className="crm-muted">No people at this company yet.</p>
          ) : (
            <ul className="crm-related__list">
              {theirPeople.map((p) => (
                <li key={p.id}>
                  <span>{personName(p) || "Unnamed person"}</span>
                  <span className="crm-muted">{p.job_title ?? p.email ?? ""}</span>
                </li>
              ))}
            </ul>
          )}
          {more(people.data)}
        </>
      ) : null}
      <h3 className="crm-subhead">Deals</h3>
      {deals.loading && !deals.data ? (
        <Skeleton height={20} />
      ) : deals.error ? (
        <p className="crm-muted">Deals could not be loaded. {errorText(deals.error)}</p>
      ) : theirDeals.length === 0 ? (
        <p className="crm-muted">No deals yet.</p>
      ) : (
        <ul className="crm-related__list">
          {theirDeals.map((d) => (
            <li key={d.id}>
              <span>{d.name || "Unnamed deal"}</span>
              <span className="crm-muted">
                {STAGE_LABEL[d.stage] ?? d.stage}
                {d.amount !== null ? `, ${money(d.amount, d.currency)}` : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
      {more(deals.data)}
    </section>
  );
}

/** One record's detail panel: the edit form, its notes and delete. */
export function RecordSheet({ kind, record, onClose, onChanged }: { kind: Kind; record: AnyRecord; onClose: () => void; onChanged: () => void }) {
  const toast = useToast();
  const canWrite = useCanWrite();
  const failure = useFailure(kind);
  const [was, setWas] = useState<Values>(() => valuesOf(kind, record));
  const [values, setValues] = useState<Values>(was);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [title, setTitle] = useState(() => recordTitle(kind, record));
  const dirty = Object.keys(values).some((k) => values[k] !== was[k]);
  async function save(event: FormEvent) {
    event.preventDefault();
    const refused = refusals(kind, values);
    if (Object.keys(refused).length > 0) return failure.show(refused);
    setBusy(true);
    failure.clear();
    try {
      const saved = await crm.update(kind, record.id, bodyOf(kind, values, was));
      const next = valuesOf(kind, saved ?? record);
      setWas(next);
      setValues(next);
      setTitle(recordTitle(kind, saved ?? record));
      toast({ message: `${recordTitle(kind, saved ?? record)} saved`, tone: "ok" });
      onChanged();
    } catch (e) {
      failure.fail(e);
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    try {
      await crm.remove(kind, record.id);
      setConfirm(false);
      toast({ message: `${title} was deleted`, tone: "ok" });
      onChanged();
      onClose();
    } catch (e) {
      toast({ message: "That did not work", hint: errorText(e), tone: "error" });
    }
  }
  const formId = `crm-edit-${record.id}`;
  return (
    <>
      <Drawer open onClose={onClose} title={title}>
        <form id={formId} className="crm-form" onSubmit={(e) => void save(e)}>
          <fieldset className="crm-fieldset" disabled={!canWrite}>
            <legend className="ui-visually-hidden">{canWrite ? `Edit this ${NOUN[kind]}` : `This ${NOUN[kind]}`}</legend>
            <RecordFields kind={kind} values={values} errors={failure.errors} readOnly={!canWrite} set={(key, value) => setValues((v) => ({ ...v, [key]: value }))} />
          </fieldset>
          {canWrite ? (
            <div className="crm-actions">
              <Button variant="primary" type="submit" disabled={busy || !dirty}>
                Save
              </Button>
              <Button variant="danger" onClick={() => setConfirm(true)}>
                Delete
              </Button>
            </div>
          ) : (
            <p className="crm-muted">You can read the CRM. Ask an admin for CRM write access to change it.</p>
          )}
        </form>
        <Related kind={kind} id={record.id} />
        <Notes kind={kind} id={record.id} />
      </Drawer>
      <Dialog
        open={confirm}
        onClose={() => setConfirm(false)}
        role="alertdialog"
        title={`Delete this ${NOUN[kind]}?`}
        description="It is removed for everyone. This cannot be undone."
        footer={
          <>
            <Button onClick={() => setConfirm(false)}>Cancel</Button>
            <Button variant="danger" onClick={() => void remove()}>
              Delete
            </Button>
          </>
        }
      >
        <p>{title}</p>
      </Dialog>
    </>
  );
}

/** Grey rows while a list or the board loads, as the other modules show. */
export function LoadingRows({ label, rows = 4, height = 36 }: { label: string; rows?: number; height?: number }) {
  return (
    <div className="crm-skeleton" role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} height={height} />
      ))}
    </div>
  );
}

export function LoadError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return <EmptyState title="Could not load the CRM" body={errorText(error)} action={<Button onClick={onRetry}>Try again</Button>} />;
}
