import { type FormEvent, type ReactNode, useId, useRef, useState } from "react";

import { ApiError } from "../../api/client";
import { Button, Checkbox, Dialog, IconButton, Input, Select, Textarea, cx } from "../../ui";
import { erpApi } from "./api";
import { addDays, currencyDigits, formatDecimal, formatMoney, lineAmount, parseDecimal, sumDecimals, todayDate } from "./format";
import { AUTOFOCUS, type LookupOption, Lookup, errorText, locale, useDialogFocus, useReturnFocus } from "./parts";
import type {
  Bill,
  ErpInfo,
  Invoice,
  Item,
  Line,
  LineWrite,
  Money,
  Payment,
  PurchaseOrder,
  Supplier,
} from "./types";

type Errors = Record<string, string>;

/** Field errors from the client's own checks and the server's `error.fields`, plus a message for the rest. */
function useFormErrors() {
  const [fields, setFields] = useState<Errors>({});
  const [message, setMessage] = useState<string | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const focusFirst = () => {
    setTimeout(() => {
      form.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus();
    });
  };
  return {
    form,
    fields,
    message,
    clear: (name?: string) => {
      if (name === undefined) {
        setFields({});
        setMessage(null);
      } else if (fields[name]) {
        const { [name]: _gone, ...rest } = fields;
        setFields(rest);
      }
    },
    /** Shows the client's checks; true when there were none. */
    check: (found: Errors): boolean => {
      setFields(found);
      setMessage(null);
      if (Object.keys(found).length) {
        focusFirst();
        return false;
      }
      return true;
    },
    fail: (error: unknown, known: readonly string[]) => {
      const named = error instanceof ApiError ? error.fields : {};
      const mine = Object.fromEntries(Object.entries(named).filter(([name]) => known.some((key) => name === key || name.startsWith(`${key}.`))));
      setFields(mine);
      const unplaced = Object.keys(named).length > Object.keys(mine).length || !Object.keys(mine).length;
      setMessage(unplaced ? errorText(error) : null);
      focusFirst();
    },
  };
}

interface FieldBoxProps {
  label: string;
  error?: string;
  hint?: ReactNode;
  optional?: boolean;
  className?: string;
  children: (props: { id: string; "aria-invalid"?: true; "aria-describedby"?: string }) => ReactNode;
}

/** A labelled control with its hint or error tied to it by `aria-describedby`. */
export function FieldBox({ label, error, hint, optional, className, children }: FieldBoxProps) {
  const id = useId();
  const noteId = `${id}-note`;
  return (
    <div className={cx("erp-field", className)}>
      <label className="erp-field__label" htmlFor={id}>
        {label}
        {optional ? <span className="erp-field__optional"> (optional)</span> : null}
      </label>
      {children({ id, "aria-invalid": error ? true : undefined, "aria-describedby": error || hint ? noteId : undefined })}
      {error ? (
        <p className="erp-field__error" id={noteId}>
          {error}
        </p>
      ) : hint ? (
        <p className="erp-field__hint" id={noteId}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}

interface FormDialogProps {
  title: string;
  submit: string;
  busy: boolean;
  message: string | null;
  formRef: React.RefObject<HTMLFormElement | null>;
  onSubmit: () => void;
  onClose: () => void;
  wide?: boolean;
  children: ReactNode;
}

function FormDialog({ title, submit, busy, message, formRef, onSubmit, onClose, wide, children }: FormDialogProps) {
  const formId = useId();
  useReturnFocus();
  useDialogFocus();
  return (
    <Dialog
      open
      onClose={busy ? () => undefined : onClose}
      title={title}
      wide={wide}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" form={formId} variant="primary" busy={busy}>
            {submit}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        ref={formRef}
        className="erp-form erp-form-box"
        noValidate
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        {message ? (
          <p className="erp-form-error" role="alert">
            {message}
          </p>
        ) : null}
        {children}
      </form>
    </Dialog>
  );
}

const trimmed = (value: string): string | undefined => value.trim() || undefined;

/** Props of every create and edit form. A form mounts open; unmounting it closes it. */
export interface FormProps<T> {
  info: ErpInfo;
  /** The draft or record to edit; none creates one. */
  existing?: T | null;
  onClose: () => void;
  onSaved: (saved: T) => void;
}

// Suppliers

export function SupplierForm({ info, existing, onClose, onSaved }: FormProps<Supplier>) {
  const errors = useFormErrors();
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState(() => ({
    name: existing?.name ?? "",
    group: existing?.group ?? "",
    country: existing?.country ?? "",
    tax_id: existing?.tax_id ?? "",
    email: existing?.email ?? "",
    phone: existing?.phone ?? "",
    currency: existing?.currency ?? info.currency ?? "",
  }));
  const set = (key: keyof typeof draft) => (value: string) => {
    setDraft((old) => ({ ...old, [key]: value }));
    errors.clear(key);
  };
  const save = async () => {
    const found: Errors = {};
    if (!draft.name.trim()) found.name = "Enter the supplier's name.";
    if (draft.email.trim() && !/^[^\s@]+@[^\s@]+$/.test(draft.email.trim())) found.email = "Enter an email address such as ap@example.com.";
    if (!errors.check(found)) return;
    setBusy(true);
    const body = {
      name: draft.name.trim(),
      group: trimmed(draft.group),
      country: trimmed(draft.country),
      tax_id: trimmed(draft.tax_id),
      email: trimmed(draft.email),
      phone: trimmed(draft.phone),
      currency: trimmed(draft.currency)?.toUpperCase(),
    };
    try {
      onSaved(existing ? await erpApi.update("supplier", existing.id, body) : await erpApi.create("supplier", body));
    } catch (error) {
      errors.fail(error, Object.keys(draft));
    } finally {
      setBusy(false);
    }
  };
  const text = (key: keyof typeof draft, label: string, extra: { optional?: boolean; hint?: string; type?: string; first?: boolean } = {}) => (
    <FieldBox label={label} error={errors.fields[key]} hint={extra.hint} optional={extra.optional}>
      {(props) => (
        <Input
          {...props}
          {...(extra.first ? AUTOFOCUS : {})}
          type={extra.type ?? "text"}
          value={draft[key]}
          onChange={(event) => set(key)(event.target.value)}
          className={cx(props["aria-invalid"] && "erp-invalid")}
        />
      )}
    </FieldBox>
  );
  return (
    <FormDialog
      title={existing ? `Edit ${existing.name}` : "New supplier"}
      submit={existing ? "Save" : "Add supplier"}
      busy={busy}
      message={errors.message}
      formRef={errors.form}
      onSubmit={() => void save()}
      onClose={onClose}
    >
      {text("name", "Name", { first: true })}
      <div className="erp-form__grid">
        {text("group", "Group", { optional: true, hint: "Such as Raw Material or Services." })}
        {text("currency", "Currency", { hint: "The currency they bill in." })}
        {text("email", "Billing email", { optional: true, type: "email" })}
        {text("phone", "Phone", { optional: true, type: "tel" })}
        {text("country", "Country", { optional: true })}
        {text("tax_id", "Tax id", { optional: true })}
      </div>
    </FormDialog>
  );
}

// Items

export function ItemForm({ info, existing, onClose, onSaved }: FormProps<Item>) {
  const errors = useFormErrors();
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState(() => ({
    code: existing?.id ?? "",
    name: existing?.name ?? "",
    group: existing?.group ?? "",
    uom: existing?.uom ?? "Nos",
    rate: existing?.rate ? formatDecimal(existing.rate.amount, locale()) : "",
    description: existing?.description ?? "",
    stock: existing?.is_stock_item ?? true,
  }));
  const currency = existing?.rate?.currency ?? info.currency ?? "USD";
  const set = (key: "code" | "name" | "group" | "uom" | "rate" | "description") => (value: string) => {
    setDraft((old) => ({ ...old, [key]: value }));
    errors.clear(key);
  };
  const save = async () => {
    const found: Errors = {};
    const rate = draft.rate.trim() ? parseDecimal(draft.rate, locale()) : undefined;
    if (!existing && !draft.code.trim()) found.code = "Enter an item code, such as STL-FRAME-A.";
    if (!draft.name.trim()) found.name = "Enter a name.";
    if (rate === null) found.rate = "Enter a price such as 1890.00.";
    if (!errors.check(found)) return;
    setBusy(true);
    const body = {
      ...(existing ? {} : { code: draft.code.trim() }),
      name: draft.name.trim(),
      group: trimmed(draft.group),
      uom: trimmed(draft.uom),
      rate: rate ?? undefined,
      description: trimmed(draft.description),
      is_stock_item: draft.stock,
    };
    try {
      onSaved(existing ? await erpApi.update("item", existing.id, body) : await erpApi.create("item", body));
    } catch (error) {
      errors.fail(error, ["code", "name", "group", "uom", "rate", "description", "is_stock_item"]);
    } finally {
      setBusy(false);
    }
  };
  return (
    <FormDialog
      title={existing ? `Edit ${existing.id}` : "New item"}
      submit={existing ? "Save" : "Add item"}
      busy={busy}
      message={errors.message}
      formRef={errors.form}
      onSubmit={() => void save()}
      onClose={onClose}
    >
      <div className="erp-form__grid">
        {existing ? null : (
          <FieldBox label="Item code" error={errors.fields.code} hint="Short and unique; it cannot change later.">
            {(props) => (
              <Input {...props} {...AUTOFOCUS} mono value={draft.code} onChange={(event) => set("code")(event.target.value)} className={cx(props["aria-invalid"] && "erp-invalid")} />
            )}
          </FieldBox>
        )}
        <FieldBox label="Name" error={errors.fields.name}>
          {(props) => (
            <Input {...props} {...(existing ? AUTOFOCUS : {})} value={draft.name} onChange={(event) => set("name")(event.target.value)} className={cx(props["aria-invalid"] && "erp-invalid")} />
          )}
        </FieldBox>
        <FieldBox label="Group" error={errors.fields.group} optional>
          {(props) => <Input {...props} value={draft.group} onChange={(event) => set("group")(event.target.value)} />}
        </FieldBox>
        <FieldBox label="Unit" error={errors.fields.uom} hint="Such as Nos, Kg or Hour.">
          {(props) => <Input {...props} value={draft.uom} onChange={(event) => set("uom")(event.target.value)} />}
        </FieldBox>
        <FieldBox label={`Standard price (${currency})`} error={errors.fields.rate} optional>
          {(props) => (
            <Input
              {...props}
              inputMode="decimal"
              value={draft.rate}
              onChange={(event) => set("rate")(event.target.value)}
              className={cx("erp-input--num", props["aria-invalid"] && "erp-invalid")}
            />
          )}
        </FieldBox>
      </div>
      <FieldBox label="Description" error={errors.fields.description} optional>
        {(props) => <Textarea {...props} rows={2} value={draft.description} onChange={(event) => set("description")(event.target.value)} />}
      </FieldBox>
      <Checkbox label="Keep stock of this item" checked={draft.stock} onChange={(stock) => setDraft((old) => ({ ...old, stock }))} />
    </FormDialog>
  );
}

// Lines

export interface LineDraft {
  key: string;
  item: LookupOption | null;
  qty: string;
  rate: string;
}

let lineCounter = 0;
const newLine = (): LineDraft => ({ key: `line-${++lineCounter}`, item: null, qty: "1", rate: "" });

export const linesFromDoc = (lines: readonly Line[] | undefined): LineDraft[] =>
  (lines ?? []).map((line) => ({
    key: `line-${++lineCounter}`,
    item: { id: line.item, label: line.item_name || line.item, detail: line.item },
    qty: formatDecimal(String(line.qty), locale()),
    rate: formatDecimal(line.rate.amount, locale()),
  }));

export async function searchItems(query: string): Promise<LookupOption[]> {
  const found = await erpApi.list("item", { q: query, limit: 20 });
  return found.items.map((item) => ({
    id: item.id,
    label: item.name,
    detail: [item.id, item.rate ? formatMoney(item.rate, locale()) : null].filter(Boolean).join(" · "),
  }));
}

/** Checks the lines and turns them into the body's `lines`; adds `lines.<i>.<field>` errors to `found`. */
function lineBody(lines: readonly LineDraft[], found: Errors): LineWrite[] {
  const used = lines.filter((line) => line.item || line.rate.trim() || (line.qty.trim() && line.qty.trim() !== "1"));
  if (!used.length) found.lines = "Add at least one item.";
  return used.map((line, index) => {
    const qty = parseDecimal(line.qty, locale());
    const rate = line.rate.trim() ? parseDecimal(line.rate, locale()) : undefined;
    if (!line.item) found[`lines.${index}.item`] = "Choose an item.";
    if (qty === null || Number(qty) <= 0) found[`lines.${index}.qty`] = "Enter a quantity more than zero.";
    if (rate === null) found[`lines.${index}.rate`] = "Enter a price such as 1890.00.";
    return { item: line.item?.id ?? "", qty: Number(qty ?? 0), ...(rate ? { rate } : {}) };
  });
}

interface LinesEditorProps {
  lines: LineDraft[];
  onChange: (lines: LineDraft[]) => void;
  errors: Errors;
  clear: (name: string) => void;
  currency: string;
}

export function LinesEditor({ lines, onChange, errors, clear, currency }: LinesEditorProps) {
  const digits = currencyDigits(currency);
  const amounts = lines.map((line) => {
    const qty = parseDecimal(line.qty, locale());
    const rate = parseDecimal(line.rate, locale());
    return qty && rate ? lineAmount(qty, rate, digits) : null;
  });
  const total: Money = { amount: sumDecimals(amounts.filter((amount): amount is string => amount !== null), digits), currency };
  const update = (index: number, patch: Partial<LineDraft>) => onChange(lines.map((line, at) => (at === index ? { ...line, ...patch } : line)));
  const pickItem = async (index: number, option: LookupOption | null) => {
    update(index, { item: option });
    clear(`lines.${index}.item`);
    clear("lines");
    if (!option) return;
    try {
      const item = await erpApi.get("item", option.id);
      if (item.rate) {
        const rate = formatDecimal(item.rate.amount, locale());
        onChange(lines.map((line, at) => (at === index ? { ...line, item: option, rate: line.rate.trim() ? line.rate : rate } : line)));
      }
    } catch {
      // The price stays blank; the server fills in the item's price.
    }
  };
  return (
    <fieldset className="erp-form-lines">
      <legend>Lines</legend>
      {errors.lines ? <p className="erp-field__error" role="alert">{errors.lines}</p> : null}
      {lines.map((line, index) => {
        const name = `Line ${index + 1}`;
        return (
          <div className="erp-form-line" key={line.key} role="group" aria-label={name}>
            <FieldBox label="Item" error={errors[`lines.${index}.item`]}>
              {(props) => (
                <Lookup
                  id={props.id}
                  value={line.item}
                  onChange={(option) => void pickItem(index, option)}
                  search={searchItems}
                  placeholder="Search items"
                  invalid={Boolean(props["aria-invalid"])}
                  describedBy={props["aria-describedby"]}
                />
              )}
            </FieldBox>
            <FieldBox label="Qty" error={errors[`lines.${index}.qty`]}>
              {(props) => (
                <Input
                  {...props}
                  inputMode="decimal"
                  value={line.qty}
                  onChange={(event) => {
                    update(index, { qty: event.target.value });
                    clear(`lines.${index}.qty`);
                  }}
                  className={cx("erp-input--num", props["aria-invalid"] && "erp-invalid")}
                />
              )}
            </FieldBox>
            <FieldBox label={`Rate (${currency})`} error={errors[`lines.${index}.rate`]}>
              {(props) => (
                <Input
                  {...props}
                  inputMode="decimal"
                  placeholder="Item price"
                  value={line.rate}
                  onChange={(event) => {
                    update(index, { rate: event.target.value });
                    clear(`lines.${index}.rate`);
                  }}
                  className={cx("erp-input--num", props["aria-invalid"] && "erp-invalid")}
                />
              )}
            </FieldBox>
            <div className="erp-form-line__amount" aria-label={`${name} amount`}>
              {amounts[index] ? formatMoney({ amount: amounts[index] ?? "0", currency }, locale()) : "—"}
            </div>
            <IconButton
              icon="trash"
              label={`Remove line ${index + 1}`}
              className="erp-form-line__remove"
              disabled={lines.length === 1}
              onClick={() => onChange(lines.filter((_, at) => at !== index))}
            />
          </div>
        );
      })}
      <div className="erp-toolbar">
        <Button size="sm" icon="plus" onClick={() => onChange([...lines, newLine()])}>
          Add line
        </Button>
        <span className="erp-form-total" style={{ marginLeft: "auto" }} aria-live="polite">
          <span>Total</span>
          <span>{formatMoney(total, locale())}</span>
        </span>
      </div>
    </fieldset>
  );
}

const partyOption = (id: string, name: string): LookupOption => ({ id, label: name, detail: id === name ? undefined : id });

async function searchSuppliers(query: string): Promise<LookupOption[]> {
  const found = await erpApi.list("supplier", { q: query, limit: 20 });
  return found.items.filter((row) => !row.disabled).map((row) => ({ id: row.id, label: row.name, detail: row.group ?? undefined }));
}

async function searchCustomers(query: string): Promise<LookupOption[]> {
  const found = await erpApi.customers({ q: query, limit: 20 });
  return found.items.filter((row) => !row.disabled).map((row) => ({ id: row.id, label: row.name, detail: row.group ?? undefined }));
}

function DateField({ label, value, onChange, error, optional, hint }: { label: string; value: string; onChange: (value: string) => void; error?: string; optional?: boolean; hint?: string }) {
  return (
    <FieldBox label={label} error={error} optional={optional} hint={hint}>
      {(props) => <Input {...props} type="date" value={value} onChange={(event) => onChange(event.target.value)} className={cx(props["aria-invalid"] && "erp-invalid")} />}
    </FieldBox>
  );
}

// Purchase orders

export function PurchaseOrderForm({ info, existing, onClose, onSaved }: FormProps<PurchaseOrder>) {
  const errors = useFormErrors();
  const [busy, setBusy] = useState(false);
  const [today] = useState(todayDate);
  const [supplier, setSupplier] = useState<LookupOption | null>(() => (existing ? partyOption(existing.supplier, existing.supplier_name) : null));
  const [date, setDate] = useState(existing?.date ?? today);
  const [requiredBy, setRequiredBy] = useState(existing?.required_by ?? addDays(today, 14));
  const [notes, setNotes] = useState(existing?.notes ?? "");
  const [lines, setLines] = useState<LineDraft[]>(() => (existing?.lines?.length ? linesFromDoc(existing.lines) : [newLine()]));
  const currency = existing?.total.currency ?? info.currency ?? "USD";
  const save = async () => {
    const found: Errors = {};
    if (!supplier) found.supplier = "Choose a supplier.";
    if (!requiredBy) found.required_by = "Enter the date you need it by.";
    else if (date && requiredBy < date) found.required_by = "Required by cannot be before the order date.";
    const body = { supplier: supplier?.id, date: date || undefined, required_by: requiredBy || undefined, notes: trimmed(notes), lines: lineBody(lines, found) };
    if (!errors.check(found)) return;
    setBusy(true);
    try {
      onSaved(existing ? await erpApi.update("purchase_order", existing.id, body) : await erpApi.create("purchase_order", body));
    } catch (error) {
      errors.fail(error, ["supplier", "date", "required_by", "notes", "lines"]);
    } finally {
      setBusy(false);
    }
  };
  return (
    <FormDialog
      wide
      title={existing ? `Edit ${existing.id}` : "New purchase order"}
      submit={existing ? "Save draft" : "Save as draft"}
      busy={busy}
      message={errors.message}
      formRef={errors.form}
      onSubmit={() => void save()}
      onClose={onClose}
    >
      <div className="erp-form__grid">
        <FieldBox label="Supplier" error={errors.fields.supplier}>
          {(props) => (
            <Lookup
              id={props.id}
              autoFocus
              value={supplier}
              onChange={(option) => {
                setSupplier(option);
                errors.clear("supplier");
              }}
              search={searchSuppliers}
              placeholder="Search suppliers"
              invalid={Boolean(props["aria-invalid"])}
              describedBy={props["aria-describedby"]}
            />
          )}
        </FieldBox>
        <DateField label="Order date" value={date} onChange={(value) => setDate(value)} error={errors.fields.date} />
        <DateField
          label="Required by"
          value={requiredBy}
          onChange={(value) => {
            setRequiredBy(value);
            errors.clear("required_by");
          }}
          error={errors.fields.required_by}
        />
      </div>
      <LinesEditor lines={lines} onChange={setLines} errors={errors.fields} clear={errors.clear} currency={currency} />
      <FieldBox label="Notes for the supplier" error={errors.fields.notes} optional>
        {(props) => <Textarea {...props} rows={2} value={notes} onChange={(event) => setNotes(event.target.value)} />}
      </FieldBox>
    </FormDialog>
  );
}

// Bills

async function searchOpenOrders(query: string): Promise<LookupOption[]> {
  const found = await erpApi.list("purchase_order", { status: "to_bill", q: query, limit: 20 });
  return found.items.map((po) => ({ id: po.id, label: `${po.id} · ${po.supplier_name}`, detail: formatMoney(po.total, locale()) }));
}

export function BillForm({ info, existing, fromPo, onClose, onSaved }: FormProps<Bill> & { fromPo?: PurchaseOrder | null }) {
  const errors = useFormErrors();
  const [busy, setBusy] = useState(false);
  const [today] = useState(todayDate);
  const [source, setSource] = useState<"po" | "lines">(existing ? "lines" : "po");
  const [po, setPo] = useState<LookupOption | null>(() => (fromPo ? { id: fromPo.id, label: `${fromPo.id} · ${fromPo.supplier_name}` } : null));
  const [supplier, setSupplier] = useState<LookupOption | null>(() => (existing ? partyOption(existing.supplier, existing.supplier_name) : null));
  const [billNo, setBillNo] = useState(existing?.bill_no ?? "");
  const [billDate, setBillDate] = useState(existing?.bill_date ?? today);
  const [dueDate, setDueDate] = useState(existing?.due_date ?? addDays(today, 30));
  const [lines, setLines] = useState<LineDraft[]>(() => (existing?.lines?.length ? linesFromDoc(existing.lines) : [newLine()]));
  const currency = existing?.total.currency ?? info.currency ?? "USD";
  const save = async () => {
    const found: Errors = {};
    if (dueDate && billDate && dueDate < billDate) found.due_date = "Due date cannot be before the bill date.";
    const dates = { bill_no: trimmed(billNo), bill_date: billDate || undefined, due_date: dueDate || undefined };
    let body;
    if (existing) {
      body = { ...dates, lines: lineBody(lines, found) };
    } else if (source === "po") {
      if (!po) found.from_po = "Choose the purchase order this bill is for.";
      body = { ...dates, from_po: po?.id };
    } else {
      if (!supplier) found.supplier = "Choose a supplier.";
      body = { ...dates, supplier: supplier?.id, lines: lineBody(lines, found) };
    }
    if (!errors.check(found)) return;
    setBusy(true);
    try {
      onSaved(existing ? await erpApi.update("bill", existing.id, body) : await erpApi.create("bill", body));
    } catch (error) {
      errors.fail(error, ["from_po", "supplier", "bill_no", "bill_date", "due_date", "lines"]);
    } finally {
      setBusy(false);
    }
  };
  const showLines = Boolean(existing) || source === "lines";
  return (
    <FormDialog
      wide
      title={existing ? `Edit ${existing.id}` : "New bill"}
      submit={existing ? "Save draft" : "Save as draft"}
      busy={busy}
      message={errors.message}
      formRef={errors.form}
      onSubmit={() => void save()}
      onClose={onClose}
    >
      {existing ? null : (
        <fieldset className="erp-choice">
          <legend>What is it for?</legend>
          <label>
            <input type="radio" name="bill-source" checked={source === "po"} onChange={() => setSource("po")} {...AUTOFOCUS} />
            A purchase order
          </label>
          <label>
            <input type="radio" name="bill-source" checked={source === "lines"} onChange={() => setSource("lines")} />
            Something else
          </label>
        </fieldset>
      )}
      <div className="erp-form__grid">
        {existing ? null : source === "po" ? (
          <FieldBox label="Purchase order" error={errors.fields.from_po} hint="Lines and prices come from the order.">
            {(props) => (
              <Lookup
                id={props.id}
                value={po}
                onChange={(option) => {
                  setPo(option);
                  errors.clear("from_po");
                }}
                search={searchOpenOrders}
                placeholder="Search orders to bill"
                invalid={Boolean(props["aria-invalid"])}
                describedBy={props["aria-describedby"]}
              />
            )}
          </FieldBox>
        ) : (
          <FieldBox label="Supplier" error={errors.fields.supplier}>
            {(props) => (
              <Lookup
                id={props.id}
                value={supplier}
                onChange={(option) => {
                  setSupplier(option);
                  errors.clear("supplier");
                }}
                search={searchSuppliers}
                placeholder="Search suppliers"
                invalid={Boolean(props["aria-invalid"])}
                describedBy={props["aria-describedby"]}
              />
            )}
          </FieldBox>
        )}
        <FieldBox label="Supplier's invoice number" error={errors.fields.bill_no} optional>
          {(props) => <Input {...props} {...(existing ? AUTOFOCUS : {})} value={billNo} onChange={(event) => setBillNo(event.target.value)} />}
        </FieldBox>
        <DateField label="Bill date" value={billDate} onChange={setBillDate} error={errors.fields.bill_date} />
        <DateField
          label="Due date"
          value={dueDate}
          onChange={(value) => {
            setDueDate(value);
            errors.clear("due_date");
          }}
          error={errors.fields.due_date}
        />
      </div>
      {showLines ? <LinesEditor lines={lines} onChange={setLines} errors={errors.fields} clear={errors.clear} currency={currency} /> : null}
    </FormDialog>
  );
}

// Invoices

export function InvoiceForm({ info, existing, onClose, onSaved }: FormProps<Invoice>) {
  const errors = useFormErrors();
  const [busy, setBusy] = useState(false);
  const [today] = useState(todayDate);
  const [customer, setCustomer] = useState<LookupOption | null>(() => (existing ? partyOption(existing.customer, existing.customer_name) : null));
  const [posting, setPosting] = useState(existing?.posting_date ?? today);
  const [due, setDue] = useState(existing?.due_date ?? addDays(today, 30));
  const [ref, setRef] = useState(existing?.customer_ref ?? "");
  const [lines, setLines] = useState<LineDraft[]>(() => (existing?.lines?.length ? linesFromDoc(existing.lines) : [newLine()]));
  const currency = existing?.total.currency ?? info.currency ?? "USD";
  const save = async () => {
    const found: Errors = {};
    if (!customer) found.customer = "Choose a customer.";
    if (due && posting && due < posting) found.due_date = "Due date cannot be before the invoice date.";
    const body = { customer: customer?.id, posting_date: posting || undefined, due_date: due || undefined, customer_ref: trimmed(ref), lines: lineBody(lines, found) };
    if (!errors.check(found)) return;
    setBusy(true);
    try {
      onSaved(existing ? await erpApi.update("invoice", existing.id, body) : await erpApi.create("invoice", body));
    } catch (error) {
      errors.fail(error, ["customer", "posting_date", "due_date", "customer_ref", "lines"]);
    } finally {
      setBusy(false);
    }
  };
  return (
    <FormDialog
      wide
      title={existing ? `Edit ${existing.id}` : "New invoice"}
      submit={existing ? "Save draft" : "Save as draft"}
      busy={busy}
      message={errors.message}
      formRef={errors.form}
      onSubmit={() => void save()}
      onClose={onClose}
    >
      <div className="erp-form__grid">
        <FieldBox label="Customer" error={errors.fields.customer}>
          {(props) => (
            <Lookup
              id={props.id}
              autoFocus
              value={customer}
              onChange={(option) => {
                setCustomer(option);
                errors.clear("customer");
              }}
              search={searchCustomers}
              placeholder="Search customers"
              invalid={Boolean(props["aria-invalid"])}
              describedBy={props["aria-describedby"]}
            />
          )}
        </FieldBox>
        <FieldBox label="Customer's reference" error={errors.fields.customer_ref} optional hint="Their PO number, if any.">
          {(props) => <Input {...props} value={ref} onChange={(event) => setRef(event.target.value)} />}
        </FieldBox>
        <DateField label="Invoice date" value={posting} onChange={setPosting} error={errors.fields.posting_date} />
        <DateField
          label="Due date"
          value={due}
          onChange={(value) => {
            setDue(value);
            errors.clear("due_date");
          }}
          error={errors.fields.due_date}
        />
      </div>
      <LinesEditor lines={lines} onChange={setLines} errors={errors.fields} clear={errors.clear} currency={currency} />
    </FormDialog>
  );
}

// Payments

export const PAYMENT_MODES = ["Wire Transfer", "Bank Draft", "Cheque", "Cash", "Credit Card"] as const;

export function PaymentForm({
  target,
  onClose,
  onSaved,
}: {
  /** The bill or invoice to pay; none asks for one. */
  target: { doctype: "bill" | "invoice"; doc: Bill | Invoice } | null;
  onClose: () => void;
  onSaved: (payment: Payment) => void;
}) {
  const errors = useFormErrors();
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<{ doctype: "bill" | "invoice"; doc: Bill | Invoice } | null>(null);
  const [kind, setKind] = useState<"bill" | "invoice">(target?.doctype ?? "bill");
  const [amount, setAmount] = useState(() => (target ? formatDecimal(target.doc.outstanding.amount, locale()) : ""));
  const [date, setDate] = useState(todayDate);
  const [mode, setMode] = useState("");
  const [reference, setReference] = useState("");
  const chosen = target ?? picked;
  const choose = async (option: LookupOption | null) => {
    errors.clear("document");
    if (!option) {
      setPicked(null);
      return;
    }
    try {
      const doc = kind === "bill" ? await erpApi.get("bill", option.id) : await erpApi.get("invoice", option.id);
      setPicked({ doctype: kind, doc });
      setAmount(formatDecimal(doc.outstanding.amount, locale()));
    } catch (error) {
      errors.fail(error, []);
    }
  };
  const searchOpen = async (query: string): Promise<LookupOption[]> => {
    const found = kind === "bill" ? await erpApi.list("bill", { status: "unpaid", q: query, limit: 20 }) : await erpApi.list("invoice", { status: "unpaid", q: query, limit: 20 });
    return found.items.map((doc) => ({
      id: doc.id,
      label: `${doc.id} · ${"supplier_name" in doc ? doc.supplier_name : doc.customer_name}`,
      detail: `${formatMoney(doc.outstanding, locale())} outstanding`,
    }));
  };
  const save = async () => {
    const found: Errors = {};
    const value = parseDecimal(amount, locale());
    if (!chosen) found.document = kind === "bill" ? "Choose the bill to pay." : "Choose the invoice that was paid.";
    if (value === null || Number(value) <= 0) found.amount = "Enter an amount more than zero.";
    if (!errors.check(found) || !chosen || value === null) return;
    setBusy(true);
    try {
      onSaved(await erpApi.pay(chosen.doctype, chosen.doc.id, { amount: value, date: date || undefined, mode: mode || undefined, reference: trimmed(reference) }));
    } catch (error) {
      errors.fail(error, ["amount", "date", "mode", "reference"]);
    } finally {
      setBusy(false);
    }
  };
  const outward = (chosen?.doctype ?? kind) === "bill";
  const currency = chosen?.doc.outstanding.currency;
  return (
    <FormDialog
      title={chosen ? (outward ? `Pay ${chosen.doc.id}` : `Record payment for ${chosen.doc.id}`) : "Record a payment"}
      submit={outward ? "Pay" : "Record payment"}
      busy={busy}
      message={errors.message}
      formRef={errors.form}
      onSubmit={() => void save()}
      onClose={onClose}
    >
      {target ? (
        <p className="erp-muted" style={{ margin: 0 }}>
          {"supplier_name" in target.doc ? target.doc.supplier_name : target.doc.customer_name} · {formatMoney(target.doc.outstanding, locale())} outstanding
        </p>
      ) : (
        <>
          <fieldset className="erp-choice">
            <legend>Payment</legend>
            <label>
              <input type="radio" name="payment-kind" checked={kind === "bill"} {...AUTOFOCUS} onChange={() => { setKind("bill"); setPicked(null); }} />
              We paid a supplier
            </label>
            <label>
              <input type="radio" name="payment-kind" checked={kind === "invoice"} onChange={() => { setKind("invoice"); setPicked(null); }} />
              A customer paid us
            </label>
          </fieldset>
          <FieldBox label={kind === "bill" ? "Bill" : "Invoice"} error={errors.fields.document}>
            {(props) => (
              <Lookup
                key={kind}
                id={props.id}
                value={picked ? { id: picked.doc.id, label: picked.doc.id } : null}
                onChange={(option) => void choose(option)}
                search={searchOpen}
                placeholder={kind === "bill" ? "Search unpaid bills" : "Search unpaid invoices"}
                invalid={Boolean(props["aria-invalid"])}
                describedBy={props["aria-describedby"]}
              />
            )}
          </FieldBox>
        </>
      )}
      <div className="erp-form__grid">
        <FieldBox label={currency ? `Amount (${currency})` : "Amount"} error={errors.fields.amount} hint={chosen ? "The full amount outstanding, unless you change it." : undefined}>
          {(props) => (
            <Input
              {...props}
              {...(target ? AUTOFOCUS : {})}
              inputMode="decimal"
              value={amount}
              onChange={(event) => {
                setAmount(event.target.value);
                errors.clear("amount");
              }}
              className={cx("erp-input--num", props["aria-invalid"] && "erp-invalid")}
            />
          )}
        </FieldBox>
        <DateField label="Date" value={date} onChange={setDate} error={errors.fields.date} />
        <FieldBox label="Mode" error={errors.fields.mode}>
          {(props) => (
            <Select
              {...props}
              value={mode}
              onChange={setMode}
              options={[{ value: "", label: "Company default" }, ...PAYMENT_MODES.map((value) => ({ value, label: value }))]}
            />
          )}
        </FieldBox>
        <FieldBox label="Reference" error={errors.fields.reference} optional hint="A wire or cheque number.">
          {(props) => <Input {...props} value={reference} onChange={(event) => setReference(event.target.value)} />}
        </FieldBox>
      </div>
    </FormDialog>
  );
}
