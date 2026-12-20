import { useEffect, useRef, useState } from "react";

import { ApiError, api } from "../../api/client";
import { Button, Checkbox, Dialog, Drawer, Field, FieldMark, IconButton, Input, PeoplePicker, Select, Textarea, useToast } from "../../ui";
import { ACCEPT, METHODS, PHOTO_NOT_READ, STATUSES, attach, oversize, prepare, errorText, type Expense, type Policy, type ReadResult, type Receipt } from "./api";
import { todayDate } from "../erp/format";
import { CurrencyControl } from "./currency";
import { FilePick } from "./pick";

export interface ExpenseFormProps {
  /** Existing expense to edit; absent for a new one. */
  expense?: Expense;
  /** A receipt to attach on save, with what reading suggested. */
  file?: File;
  read?: ReadResult;
  policy: Policy;
  isAdmin: boolean;
  meId: string;
  title: string;
  /** Shows the expense without changing it: for a reimbursed expense of a member, or a person without expenses:write. */
  readOnly?: boolean;
  onSaved: () => void;
  onClose: () => void;
}


/** Body fields the server may name in `error.fields`, by the form field that shows them. */
const FIELD_OF: Record<string, string> = { spent_on: "date", amount: "amount", currency: "currency", merchant: "merchant", category: "category", purpose: "purpose", notes: "notes", person_id: "person", payment_method: "method", payout_reference: "reference" };

export function ExpenseForm({ expense, file, read, policy, isAdmin, meId, title, readOnly = false, onSaved, onClose }: ExpenseFormProps) {
  const toast = useToast();
  const fields = read?.fields ?? {};
  const filled = new Set(read?.filled ?? expense?.read_fields ?? []);
  const [person, setPerson] = useState(expense?.person_id ?? meId);
  const [date, setDate] = useState(expense?.spent_on ?? fields.spent_on ?? todayDate());
  const [merchant, setMerchant] = useState(expense?.merchant ?? fields.merchant ?? "");
  const [amount, setAmount] = useState(expense?.amount ?? fields.amount ?? "");
  const [currency, setCurrency] = useState(expense?.currency ?? fields.currency ?? policy.currency);
  const [category, setCategory] = useState(expense?.category ?? fields.category ?? "");
  const [purpose, setPurpose] = useState(expense?.purpose ?? fields.purpose ?? "");
  const [method, setMethod] = useState(expense?.payment_method ?? "personal_card");
  const [notes, setNotes] = useState(expense?.notes ?? "");
  const [reimb, setReimb] = useState<boolean | null>(expense?.reimbursable ?? null);
  const [status, setStatus] = useState(expense?.status ?? "to_reimburse");
  const [reference, setReference] = useState(expense?.payout_reference ?? "");
  const [receipts, setReceipts] = useState(expense?.receipts ?? []);
  const [dropping, setDropping] = useState<Receipt | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const top = useRef<HTMLParagraphElement>(null);
  // A failure is said at the top of the form and brought into view: at 390 the bottom of a long form is off screen.
  useEffect(() => {
    if (error) top.current?.scrollIntoView({ block: "nearest" });
  }, [error]);
  /** Puts a failed request's message on the fields it names, and the rest at the top. */
  function fail(e: unknown, prefix = "") {
    const named: Record<string, string> = {};
    if (e instanceof ApiError) {
      for (const [field, message] of Object.entries(e.fields)) named[FIELD_OF[field] ?? field] = message;
    }
    setFieldErrors(named);
    setError(Object.keys(named).length ? `${prefix}Check the fields marked below.` : `${prefix}${errorText(e)}`);
  }

  const cat = policy.categories.find((c) => c.name === category);
  const defaultReimb = cat?.reimbursable ?? true;
  const reimbursable = reimb ?? defaultReimb;
  const note = (key: string) => (filled.has(key) && !expense ? <span className="exp-note">Read from receipt</span> : null);
  const categories = [{ value: "", label: "No category" }, ...policy.categories.map((c) => ({ value: c.name, label: c.name }))];
  if (category && !cat) categories.push({ value: category, label: category });

  async function save() {
    if (!/^-?\d+(\.\d+)?$/.test(amount.trim())) {
      setFieldErrors({ amount: amount.trim() ? "Enter the amount as a number, such as 12.50." : "Enter an amount." });
      setError("Check the fields marked below.");
      return;
    }
    setBusy(true);
    setError(null);
    setFieldErrors({});
    const body = {
      person_id: person,
      spent_on: date,
      merchant,
      amount: amount.trim(),
      currency: currency.trim().toUpperCase(),
      category: category || null,
      purpose,
      payment_method: method,
      notes,
      reimbursable: reimb,
      read_fields: expense ? undefined : [...filled],
    };
    let id = expense?.id;
    try {
      if (expense) {
        const patch: Record<string, unknown> = { ...body };
        if (isAdmin && status !== expense.status && status !== "reimbursed") patch.status = status;
        await api.patch(`/api/v1/expenses/${expense.id}`, patch);
        if (isAdmin && status === "reimbursed" && expense.status !== "reimbursed") {
          await api.post(`/api/v1/expenses/${expense.id}/reimburse`, { provider: "manual", reference: reference || undefined });
        } else if (isAdmin && status !== "reimbursed" && expense.status === "reimbursed") {
          await api.post(`/api/v1/expenses/${expense.id}/unreimburse`);
        }
      } else {
        const made = await api.post<Expense>("/api/v1/expenses", body);
        id = made.id;
        if (isAdmin && status === "reimbursed") await api.post(`/api/v1/expenses/${id}/reimburse`, { provider: "manual", reference: reference || undefined });
      }
    } catch (e) {
      setBusy(false);
      fail(e);
      return;
    }
    if (file && id && !expense) {
      try {
        await attach(id, file);
      } catch (e) {
        setBusy(false);
        fail(e, "Saved, but the receipt did not attach. ");
        return;
      }
    }
    setBusy(false);
    const name = merchant.trim() || (expense ? "The expense" : "An expense");
    toast({ tone: "ok", message: expense ? `${name} saved` : `${name} added` });
    onSaved();
  }

  async function addReceipt(files: File[]) {
    const picked = files[0];
    if (!picked || !expense) return;
    if (oversize(picked)) {
      setError(`${picked.name} is over 20 MiB. The limit is 20 MiB per receipt.`);
      return;
    }
    setUploading(true);
    try {
      await attach(expense.id, await prepare(picked));
      const fresh = await api.get<Expense>(`/api/v1/expenses/${expense.id}`);
      setReceipts(fresh.receipts);
      toast({ tone: "ok", message: `${picked.name} added` });
    } catch (e) {
      fail(e);
    } finally {
      setUploading(false);
    }
  }

  async function dropReceipt(id: string) {
    setDropping(null);
    if (!expense) return;
    try {
      await api.del(`/api/v1/expenses/${expense.id}/receipts/${id}`);
      const gone = receipts.find((r) => r.id === id);
      setReceipts((was) => was.filter((r) => r.id !== id));
      toast({ tone: "ok", message: `${gone?.name ?? "The receipt"} was deleted` });
    } catch (e) {
      fail(e);
    }
  }

  return (
    <Drawer
      open
      onClose={onClose}
      title={title}
      footer={
        readOnly ? (
          <Button onClick={onClose}>Close</Button>
        ) : (
          <>
            <Button onClick={onClose}>{file && !expense ? "Skip" : "Cancel"}</Button>
            <Button variant="primary" busy={busy} disabled={uploading} onClick={() => void save()}>
              Save
            </Button>
          </>
        )
      }
    >
      <form
        className="exp-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {error ? (
          <p ref={top} className="exp-error" role="alert">
            {error}
          </p>
        ) : null}
        {readOnly ? (
          <p className="exp-note">
            {expense?.status === "reimbursed" && isAdmin === false ? "This expense is reimbursed, so only an admin can change it." : "You can see this expense but not change it."}
          </p>
        ) : null}
        <fieldset className="exp-fieldset" disabled={readOnly}>
        <legend className="ui-visually-hidden">{title}</legend>
        {read?.error?.code === "reading_unsupported" ? (
          <p className="exp-note">{PHOTO_NOT_READ}</p>
        ) : read?.error ? (
          <p className="exp-note">The receipt could not be read: {read.error.message.replace(/\.$/, "")}. Fill the fields in by hand.</p>
        ) : null}
        {file && !expense ? <p className="exp-note">Receipt: {file.name}</p> : null}
        {isAdmin ? (
          <Field label="Person" required={false} error={fieldErrors.person}>
            {(id) => <PeoplePicker id={id} label="Person" multiple={false} disabled={readOnly} value={person ? [person] : []} onChange={(v) => setPerson(v[0] ?? meId)} />}
          </Field>
        ) : null}
        <div className="exp-row2">
          <Field label="Date" required hint={note("spent_on")} error={fieldErrors.date}>
            <Input type="date" required value={date} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label="Merchant" required={false} hint={note("merchant")} error={fieldErrors.merchant}>
            <Input value={merchant} onChange={(e) => setMerchant(e.target.value)} />
          </Field>
        </div>
        <div className="exp-row2">
          <Field label="Amount" required hint={note("amount")} error={fieldErrors.amount}>
            <Input inputMode="decimal" required value={amount} onChange={(e) => setAmount(e.target.value)} />
          </Field>
          <Field label="Currency" required hint={note("currency")} error={fieldErrors.currency}>
            {(id) => <CurrencyControl id={id} required value={currency} policyCurrency={policy.currency} onChange={setCurrency} />}
          </Field>
        </div>
        <div className="exp-row2">
          <Field label="Category" required={false} hint={note("category")} error={fieldErrors.category}>
            <Select value={category} options={categories} onChange={setCategory} />
          </Field>
          <Field label="Payment method" required={false} error={fieldErrors.method}>
            <Select value={method} options={METHODS} onChange={setMethod} />
          </Field>
        </div>
        <Field label="Purpose" required={false} hint={note("purpose")} error={fieldErrors.purpose}>
          <Input value={purpose} onChange={(e) => setPurpose(e.target.value)} />
        </Field>
        <Field label="Notes" required={false} error={fieldErrors.notes}>
          <Textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
        <Checkbox
          label={
            <>
              {`Reimbursable${reimb === null ? " (from policy)" : ""}`}
              <FieldMark required={false} />
            </>
          }
          checked={reimbursable}
          onChange={(checked) => setReimb(checked === defaultReimb ? null : checked)}
        />
        {expense ? (
          <div>
            <span className="ui-field__label">Receipts</span>
            {receipts.length === 0 ? <p className="exp-note">No receipts yet.</p> : null}
            <ul className="exp-receipts">
              {receipts.map((r) => (
                <li key={r.id}>
                  <a href={api.url(`/api/v1/expenses/${expense.id}/receipts/${r.id}`)} target="_blank" rel="noreferrer">
                    {r.name}
                  </a>
                  {readOnly ? null : <IconButton icon="trash" label={`Delete receipt ${r.name}`} size="sm" onClick={() => setDropping(r)} />}
                </li>
              ))}
            </ul>
            {readOnly ? null : (
              <div className="exp-actions">
                <FilePick label="Add receipt" accept={ACCEPT} busy={uploading} onFiles={(files) => void addReceipt(files)} />
              </div>
            )}
          </div>
        ) : null}
        {isAdmin ? (
          <>
            <Field label="Status" required={false}>
              <Select value={status} options={STATUSES} onChange={(v) => setStatus(v as Expense["status"])} />
            </Field>
            {status === "reimbursed" ? (
              <Field label="Reimbursement reference" required={false} error={fieldErrors.reference}>
                <Input value={reference} onChange={(e) => setReference(e.target.value)} />
              </Field>
            ) : null}
          </>
        ) : null}
        </fieldset>
      </form>
      <Dialog
        open={dropping !== null}
        onClose={() => setDropping(null)}
        role="alertdialog"
        title="Delete this receipt?"
        description="The file is removed from this expense. This cannot be undone."
        footer={
          <>
            <Button onClick={() => setDropping(null)}>Cancel</Button>
            <Button variant="danger" onClick={() => dropping && void dropReceipt(dropping.id)}>
              Delete receipt
            </Button>
          </>
        }
      >
        <p>{dropping?.name ?? ""}</p>
      </Dialog>
    </Drawer>
  );
}
