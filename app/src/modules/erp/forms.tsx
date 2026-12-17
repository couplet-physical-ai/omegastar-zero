import { type ReactNode, useEffect, useRef, useState } from "react";

import {
  Button,
  CheckboxField,
  type FieldBinding,
  fieldAria,
  FieldGroup,
  FieldHelp,
  FieldMark,
  type FieldName,
  type FormApi,
  FormDialog,
  type FormRules,
  IconButton,
  Input,
  SelectField,
  TextAreaField,
  TextField,
  formKey,
  useForm,
} from "../../ui";
import { erpApi } from "./api";
import { customerCreator, itemCreator, supplierCreator } from "./creators";
import { firstRadio, LookupField, renameFields, withChecks } from "./fields";
import { addDays, currencyDigits, formatDecimal, formatMoney, lineAmount, parseDecimal, sumDecimals, todayDate } from "./format";
import { type LookupOption, Lookup, locale, useReturnFocus } from "./parts";
import { amount, day, duplicateCodes, isUsed, type LineDraft, lineProblems, lines as linesRule, linesWhen, notBefore, price } from "./rules";
import type { Bill, Customer, ErpInfo, Invoice, Item, Line, LineWrite, Money, Payment, PurchaseOrder, Supplier } from "./types";

export type { LineDraft } from "./rules";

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

interface SupplierValues {
  name: string;
  group: string;
  country: string;
  tax_id: string;
  email: string;
  phone: string;
  currency: string;
}

export function SupplierForm({ info, existing, onClose, onSaved }: FormProps<Supplier>) {
  useReturnFocus();
  const [initial] = useState<SupplierValues>(() => ({
    name: existing?.name ?? "",
    group: existing?.group ?? "",
    country: existing?.country ?? "",
    tax_id: existing?.tax_id ?? "",
    email: existing?.email ?? "",
    phone: existing?.phone ?? "",
    currency: existing?.currency ?? info.currency ?? "",
  }));
  const form = useForm({
    formKey: formKey("erp", "supplier", existing?.id ?? "new"),
    initial,
    rules: { name: { required: true }, email: { format: "email" } },
    onSubmit: (values: SupplierValues) => {
      const body = {
        name: values.name.trim(),
        group: trimmed(values.group),
        country: trimmed(values.country),
        tax_id: trimmed(values.tax_id),
        email: trimmed(values.email),
        phone: trimmed(values.phone),
        currency: trimmed(values.currency)?.toUpperCase(),
      };
      return existing ? erpApi.update("supplier", existing.id, body) : erpApi.create("supplier", body);
    },
    onSuccess: (saved) => onSaved(saved),
    serverCodes: existing ? undefined : duplicateCodes("name"),
  });
  return (
    <FormDialog
      form={form}
      title={existing ? `Edit ${existing.name}` : "New supplier"}
      submit={existing ? "Save" : "Add supplier"}
      onClose={onClose}
      className="erp-form erp-form-box"
    >
      <TextField name="name" label="Name" autoComplete="off" />
      <div className="erp-form__grid">
        <TextField name="group" label="Group" hint="Such as Raw Material or Services." />
        <TextField name="currency" label="Currency" hint="The currency they bill in." />
        <TextField name="email" label="Billing email" type="email" />
        <TextField name="phone" label="Phone" type="tel" />
        <TextField name="country" label="Country" />
        <TextField name="tax_id" label="Tax id" />
      </div>
    </FormDialog>
  );
}

// Customers

interface CustomerValues {
  name: string;
  group: string;
  email: string;
  currency: string;
}

export function CustomerForm({ info, existing, onClose, onSaved }: FormProps<Customer>) {
  useReturnFocus();
  const [initial] = useState<CustomerValues>(() => ({
    name: existing?.name ?? "",
    group: existing?.group ?? "",
    email: existing?.email ?? "",
    currency: existing?.currency ?? info.currency ?? "",
  }));
  const form = useForm({
    formKey: formKey("erp", "customer", existing?.id ?? "new"),
    initial,
    rules: { name: { required: true }, email: { format: "email" } },
    onSubmit: (values: CustomerValues) => {
      const body = {
        name: values.name.trim(),
        group: trimmed(values.group),
        email: trimmed(values.email),
        currency: trimmed(values.currency)?.toUpperCase(),
      };
      return existing ? erpApi.update("customer", existing.id, body) : erpApi.create("customer", body);
    },
    onSuccess: (saved) => onSaved(saved),
    serverCodes: existing ? undefined : duplicateCodes("name"),
  });
  return (
    <FormDialog
      form={form}
      title={existing ? `Edit ${existing.name}` : "New customer"}
      submit={existing ? "Save" : "Add customer"}
      onClose={onClose}
      className="erp-form erp-form-box"
    >
      <TextField name="name" label="Name" autoComplete="off" />
      <div className="erp-form__grid">
        <TextField name="group" label="Group" hint="Such as Commercial." />
        <TextField name="currency" label="Currency" hint="The currency you invoice them in." />
        <TextField name="email" label="Billing email" type="email" />
      </div>
    </FormDialog>
  );
}

// Items

interface ItemValues {
  code: string;
  name: string;
  group: string;
  uom: string;
  rate: string;
  description: string;
  is_stock_item: boolean;
}

export function ItemForm({ info, existing, onClose, onSaved }: FormProps<Item>) {
  useReturnFocus();
  const [initial] = useState<ItemValues>(() => ({
    code: existing?.id ?? "",
    name: existing?.name ?? "",
    group: existing?.group ?? "",
    uom: existing?.uom ?? "Nos",
    rate: existing?.rate ? formatDecimal(existing.rate.amount, locale()) : "",
    description: existing?.description ?? "",
    is_stock_item: existing?.is_stock_item ?? true,
  }));
  const currency = existing?.rate?.currency ?? info.currency ?? "USD";
  const form = useForm({
    formKey: formKey("erp", "item", existing?.id ?? "new"),
    initial,
    rules: { code: existing ? undefined : { required: true, label: "Item code" }, name: { required: true }, rate: price },
    onSubmit: (values: ItemValues) => {
      const rate = values.rate.trim() ? parseDecimal(values.rate, locale()) : null;
      const body = {
        ...(existing ? {} : { code: values.code.trim() }),
        name: values.name.trim(),
        group: trimmed(values.group),
        uom: trimmed(values.uom),
        rate: rate ?? undefined,
        description: trimmed(values.description),
        is_stock_item: values.is_stock_item,
      };
      return existing ? erpApi.update("item", existing.id, body) : erpApi.create("item", body);
    },
    onSuccess: (saved) => onSaved(saved),
    serverCodes: existing ? undefined : duplicateCodes("code"),
  });
  return (
    <FormDialog
      form={form}
      title={existing ? `Edit ${existing.id}` : "New item"}
      submit={existing ? "Save" : "Add item"}
      onClose={onClose}
      className="erp-form erp-form-box"
    >
      <div className="erp-form__grid">
        {existing ? null : <TextField name="code" label="Item code" mono autoComplete="off" hint="Short and unique; it cannot change later." />}
        <TextField name="name" label="Name" />
        <TextField name="group" label="Group" />
        <TextField name="uom" label="Unit" hint="Such as Nos, Kg or Hour." />
        <TextField name="rate" label={`Standard price (${currency})`} inputMode="decimal" className="erp-field--num" />
      </div>
      <TextAreaField name="description" label="Description" rows={2} />
      <CheckboxField name="is_stock_item" label="Keep stock of this item" />
    </FormDialog>
  );
}

// Lines

const newLine = (): LineDraft => ({ key: `line-${Math.random().toString(36).slice(2, 10)}`, item: null, qty: "1", rate: "" });

export const linesFromDoc = (lines: readonly Line[] | undefined): LineDraft[] =>
  (lines ?? []).map((line) => ({
    ...newLine(),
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

interface LinesValues {
  lines: LineDraft[];
}

/** The used lines as the body's `lines`; blank rows are left out. */
function lineBody(rows: readonly LineDraft[]): LineWrite[] {
  return rows.filter(isUsed).map((line) => {
    const rate = line.rate.trim() ? parseDecimal(line.rate, locale()) : null;
    return { item: line.item?.id ?? "", qty: Number(parseDecimal(line.qty, locale()) ?? 0), ...(rate ? { rate } : {}) };
  });
}

/** Sends the lines; the server's `lines.<i>.<cell>` counts only the rows sent, so its errors go back to the row on screen. */
async function sendingLines<T>(rows: readonly LineDraft[], send: (lines: LineWrite[]) => Promise<T>): Promise<T> {
  const shown = rows.flatMap((line, row) => (isUsed(line) ? [row] : []));
  try {
    return await send(lineBody(rows));
  } catch (error) {
    throw renameFields(error, (name) => name.replace(/^lines\.(\d+)\./, (whole, sent: string) => {
      const row = shown[Number(sent)];
      return row === undefined ? whole : `lines.${row}.`;
    }));
  }
}

/**
 * One cell of a line, labelled with its Required or Optional mark.
 * The cells live inside the `lines` array, so no rule of their own gives the mark.
 * A used line needs its item and quantity, and a blank rate takes the item's price.
 */
function LineCell({ field, label, required, children }: { field: FieldBinding; label: string; required: boolean; children: ReactNode }) {
  return (
    <div className="ui-field">
      <label className="ui-field__label" htmlFor={field.id}>
        {label}
        <FieldMark required={required} />
      </label>
      {children}
      <FieldHelp field={field} />
    </div>
  );
}

export function LinesEditor<V extends LinesValues>({ form, currency }: { form: FormApi<V>; currency: string }) {
  const rows = form.values.lines;
  const { register } = form;
  useEffect(() => {
    register("lines", { label: "Lines" });
    for (let row = 0; row < rows.length; row += 1) {
      register(`lines.${row}.item`, { label: `Line ${row + 1} item` });
      register(`lines.${row}.qty`, { label: `Line ${row + 1} quantity` });
      register(`lines.${row}.rate`, { label: `Line ${row + 1} rate` });
    }
  }, [register, rows.length]);
  const digits = currencyDigits(currency);
  const amounts = rows.map((line) => {
    const qty = parseDecimal(line.qty, locale());
    const rate = parseDecimal(line.rate, locale());
    return qty && rate ? lineAmount(qty, rate, digits) : null;
  });
  const total: Money = { amount: sumDecimals(amounts.filter((value): value is string => value !== null), digits), currency };
  /** Changes the lines from the latest ones, so a price that arrives after a pick lands on what is there by then. */
  const put = (change: (lines: LineDraft[]) => LineDraft[]) => form.patch((values) => ({ lines: change(values.lines) }) as Partial<V>);
  const clear = (name: string) => {
    if (form.errors[name as FieldName<V>]) form.setError(name as FieldName<V>, null);
  };
  const clearCells = () => {
    for (const name of Object.keys(form.errors)) if (name.startsWith("lines.")) form.setError(name as FieldName<V>, null);
  };
  const update = (index: number, change: Partial<LineDraft>) => put((lines) => lines.map((line, at) => (at === index ? { ...line, ...change } : line)));
  const pickItem = async (index: number, key: string, option: LookupOption | null) => {
    update(index, { item: option });
    clear(`lines.${index}.item`);
    if (!option) return;
    try {
      const item = await erpApi.get("item", option.id);
      if (!item.rate) return;
      const rate = formatDecimal(item.rate.amount, locale());
      put((lines) => lines.map((line) => (line.key === key && line.item?.id === option.id && !line.rate.trim() ? { ...line, rate } : line)));
    } catch {
      // The price stays blank; the server fills in the item's price.
    }
  };
  // The lines editor serves forms of several value types; its fields are read without them.
  const binding = (name: string) => form.field(name as FieldName<V>) as unknown as FieldBinding;
  const group = binding("lines");
  const groupError = group.error ? `${group.id}-error` : undefined;
  return (
    <fieldset className="erp-form-lines" id={group.id} tabIndex={-1} aria-describedby={groupError}>
      <legend className="ui-field__label">
        Lines
        <FieldMark required={group.required} />
      </legend>
      <FieldHelp field={group} />
      {rows.map((line, index) => {
        const name = `Line ${index + 1}`;
        const item = binding(`lines.${index}.item`);
        const qty = binding(`lines.${index}.qty`);
        const rate = binding(`lines.${index}.rate`);
        return (
          <div className="erp-form-line" key={line.key} role="group" aria-label={name}>
            <LineCell field={item} label="Item" required>
              <Lookup
                id={item.id}
                value={line.item}
                onChange={(option) => void pickItem(index, line.key, option)}
                search={searchItems}
                placeholder="Search items"
                create={itemCreator}
                required
                invalid={Boolean(item.error) || (index === 0 && Boolean(group.error))}
                describedBy={[item.describedBy, index === 0 ? groupError : undefined].filter(Boolean).join(" ") || undefined}
              />
            </LineCell>
            <LineCell field={qty} label="Qty" required>
              <Input
                id={qty.id}
                inputMode="decimal"
                value={line.qty}
                onChange={(event) => {
                  update(index, { qty: event.target.value });
                  clear(qty.name);
                }}
                className="erp-input--num"
                {...fieldAria({ ...qty, required: true })}
              />
            </LineCell>
            <LineCell field={rate} label={`Rate (${currency})`} required={false}>
              <Input
                id={rate.id}
                inputMode="decimal"
                placeholder="Item price"
                value={line.rate}
                onChange={(event) => {
                  update(index, { rate: event.target.value });
                  clear(rate.name);
                }}
                className="erp-input--num"
                {...fieldAria({ ...rate, required: false })}
              />
            </LineCell>
            <div className="erp-form-line__amount" aria-label={`${name} amount`}>
              {amounts[index] ? formatMoney({ amount: amounts[index] ?? "0", currency }, locale()) : "—"}
            </div>
            <IconButton
              icon="trash"
              label={`Remove line ${index + 1}`}
              className="erp-form-line__remove"
              disabled={rows.length === 1}
              onClick={() => {
                clearCells();
                put((lines) => lines.filter((_, at) => at !== index));
              }}
            />
          </div>
        );
      })}
      <div className="erp-toolbar">
        <Button size="sm" icon="plus" onClick={() => put((lines) => [...lines, newLine()])}>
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

// Purchase orders

interface PurchaseOrderValues extends LinesValues {
  supplier: LookupOption | null;
  date: string;
  required_by: string;
  notes: string;
}

const purchaseOrderRules: FormRules<PurchaseOrderValues> = {
  supplier: { required: true, label: "Supplier" },
  date: day,
  required_by: { required: true, ...notBefore("date", "Required by cannot be before the order date.") },
  lines: linesRule,
};

export function PurchaseOrderForm({ info, existing, onClose, onSaved }: FormProps<PurchaseOrder>) {
  useReturnFocus();
  const [initial] = useState<PurchaseOrderValues>(() => {
    const today = todayDate();
    return {
      supplier: existing ? partyOption(existing.supplier, existing.supplier_name) : null,
      date: existing?.date ?? today,
      required_by: existing?.required_by ?? addDays(today, 14),
      notes: existing?.notes ?? "",
      lines: existing?.lines?.length ? linesFromDoc(existing.lines) : [newLine()],
    };
  });
  const currency = existing?.total.currency ?? info.currency ?? "USD";
  const form = useForm({
    formKey: formKey("erp", "purchase_order", existing?.id ?? "new"),
    initial,
    rules: purchaseOrderRules,
    onSubmit: (values: PurchaseOrderValues) =>
      sendingLines(values.lines, (lines) => {
        const body = {
          supplier: values.supplier?.id,
          date: values.date || undefined,
          required_by: values.required_by || undefined,
          notes: trimmed(values.notes),
          lines,
        };
        return existing ? erpApi.update("purchase_order", existing.id, body) : erpApi.create("purchase_order", body);
      }),
    onSuccess: (saved) => onSaved(saved),
  });
  const checked = withChecks(form, purchaseOrderRules, (values) => lineProblems(values.lines));
  return (
    <FormDialog
      form={checked}
      wide
      title={existing ? `Edit ${existing.id}` : "New purchase order"}
      submit={existing ? "Save draft" : "Save as draft"}
      onClose={onClose}
      className="erp-form erp-form-box"
    >
      <div className="erp-form__grid">
        <LookupField name="supplier" label="Supplier" search={searchSuppliers} placeholder="Search suppliers" create={supplierCreator} />
        <TextField name="date" label="Order date" type="date" />
        <TextField name="required_by" label="Required by" type="date" />
      </div>
      <LinesEditor form={checked} currency={currency} />
      <TextAreaField name="notes" label="Notes for the supplier" rows={2} />
    </FormDialog>
  );
}

// Bills

async function searchOpenOrders(query: string): Promise<LookupOption[]> {
  const found = await erpApi.list("purchase_order", { status: "to_bill", q: query, limit: 20 });
  return found.items.map((po) => ({ id: po.id, label: `${po.id} · ${po.supplier_name}`, detail: formatMoney(po.total, locale()) }));
}

interface BillValues extends LinesValues {
  source: "po" | "lines";
  from_po: LookupOption | null;
  supplier: LookupOption | null;
  bill_no: string;
  bill_date: string;
  due_date: string;
}

/** A new bill for a purchase order sends the order; one for something else, or an edit, sends the lines. */
const byOrder = (existing: boolean, values: BillValues): boolean => !existing && values.source === "po";

/** What a bill needs hangs on what it is for, so the marks follow the choice (`bill` in writes.rs). */
const billRules = (existing: boolean): FormRules<BillValues> => ({
  source: { required: !existing, label: "What is it for?" },
  from_po: { required: (values) => byOrder(existing, values), label: "Purchase order" },
  supplier: { required: (values) => !existing && values.source === "lines", label: "Supplier" },
  bill_date: day,
  due_date: notBefore("bill_date", "Due date cannot be before the bill date."),
  lines: linesWhen((values) => !byOrder(existing, values as BillValues)),
});

export function BillForm({ info, existing, fromPo, onClose, onSaved }: FormProps<Bill> & { fromPo?: PurchaseOrder | null }) {
  useReturnFocus();
  const [initial] = useState<BillValues>(() => {
    const today = todayDate();
    return {
      source: existing ? "lines" : "po",
      from_po: fromPo ? { id: fromPo.id, label: `${fromPo.id} · ${fromPo.supplier_name}` } : null,
      supplier: existing ? partyOption(existing.supplier, existing.supplier_name) : null,
      bill_no: existing?.bill_no ?? "",
      bill_date: existing?.bill_date ?? today,
      due_date: existing?.due_date ?? addDays(today, 30),
      lines: existing?.lines?.length ? linesFromDoc(existing.lines) : [newLine()],
    };
  });
  const currency = existing?.total.currency ?? info.currency ?? "USD";
  const rules = billRules(Boolean(existing));
  const form = useForm({
    formKey: formKey("erp", "bill", existing?.id ?? (fromPo ? `from-${fromPo.id}` : "new")),
    initial,
    rules,
    onSubmit: (values: BillValues) => {
      const dates = { bill_no: trimmed(values.bill_no), bill_date: values.bill_date || undefined, due_date: values.due_date || undefined };
      if (existing) return sendingLines(values.lines, (lines) => erpApi.update("bill", existing.id, { ...dates, lines }));
      if (values.source === "po") return erpApi.create("bill", { ...dates, from_po: values.from_po?.id });
      return sendingLines(values.lines, (lines) => erpApi.create("bill", { ...dates, supplier: values.supplier?.id, lines }));
    },
    onSuccess: (saved) => onSaved(saved),
  });
  const fromOrder = byOrder(Boolean(existing), form.values);
  const checked = withChecks(form, rules, (values) => (byOrder(Boolean(existing), values) ? {} : lineProblems(values.lines)));
  return (
    <FormDialog
      form={checked}
      wide
      title={existing ? `Edit ${existing.id}` : "New bill"}
      submit={existing ? "Save draft" : "Save as draft"}
      onClose={onClose}
      className="erp-form erp-form-box"
    >
      {existing ? null : (
        <FieldGroup name="source" label="What is it for?" className="erp-choice">
          {(source) => (
            <>
              <label>
                <input type="radio" name="source" checked={source.value === "po"} onChange={() => source.onChange("po")} {...firstRadio(source)} />A purchase order
              </label>
              <label>
                <input type="radio" name="source" checked={source.value === "lines"} onChange={() => source.onChange("lines")} />
                Something else
              </label>
            </>
          )}
        </FieldGroup>
      )}
      <div className="erp-form__grid">
        {existing ? null : fromOrder ? (
          <LookupField name="from_po" label="Purchase order" hint="Lines and prices come from the order." search={searchOpenOrders} placeholder="Search orders to bill" />
        ) : (
          <LookupField name="supplier" label="Supplier" search={searchSuppliers} placeholder="Search suppliers" create={supplierCreator} />
        )}
        <TextField name="bill_no" label="Supplier's invoice number" />
        <TextField name="bill_date" label="Bill date" type="date" />
        <TextField name="due_date" label="Due date" type="date" />
      </div>
      {fromOrder ? null : <LinesEditor form={checked} currency={currency} />}
    </FormDialog>
  );
}

// Invoices

interface InvoiceValues extends LinesValues {
  customer: LookupOption | null;
  posting_date: string;
  due_date: string;
  customer_ref: string;
}

const invoiceRules: FormRules<InvoiceValues> = {
  customer: { required: true, label: "Customer" },
  posting_date: day,
  due_date: notBefore("posting_date", "Due date cannot be before the invoice date."),
  lines: linesRule,
};

export function InvoiceForm({ info, existing, onClose, onSaved }: FormProps<Invoice>) {
  useReturnFocus();
  const [initial] = useState<InvoiceValues>(() => {
    const today = todayDate();
    return {
      customer: existing ? partyOption(existing.customer, existing.customer_name) : null,
      posting_date: existing?.posting_date ?? today,
      due_date: existing?.due_date ?? addDays(today, 30),
      customer_ref: existing?.customer_ref ?? "",
      lines: existing?.lines?.length ? linesFromDoc(existing.lines) : [newLine()],
    };
  });
  const currency = existing?.total.currency ?? info.currency ?? "USD";
  const form = useForm({
    formKey: formKey("erp", "invoice", existing?.id ?? "new"),
    initial,
    rules: invoiceRules,
    onSubmit: (values: InvoiceValues) =>
      sendingLines(values.lines, (lines) => {
        const body = {
          customer: values.customer?.id,
          posting_date: values.posting_date || undefined,
          due_date: values.due_date || undefined,
          customer_ref: trimmed(values.customer_ref),
          lines,
        };
        return existing ? erpApi.update("invoice", existing.id, body) : erpApi.create("invoice", body);
      }),
    onSuccess: (saved) => onSaved(saved),
  });
  const checked = withChecks(form, invoiceRules, (values) => lineProblems(values.lines));
  return (
    <FormDialog
      form={checked}
      wide
      title={existing ? `Edit ${existing.id}` : "New invoice"}
      submit={existing ? "Save draft" : "Save as draft"}
      onClose={onClose}
      className="erp-form erp-form-box"
    >
      <div className="erp-form__grid">
        <LookupField name="customer" label="Customer" search={searchCustomers} placeholder="Search customers" create={customerCreator} />
        <TextField name="customer_ref" label="Customer's reference" hint="Their PO number, if any." />
        <TextField name="posting_date" label="Invoice date" type="date" />
        <TextField name="due_date" label="Due date" type="date" />
      </div>
      <LinesEditor form={checked} currency={currency} />
    </FormDialog>
  );
}

// Payments

export const PAYMENT_MODES = ["Wire Transfer", "Bank Draft", "Cheque", "Cash", "Credit Card"] as const;

type PayKind = "bill" | "invoice";

interface PaymentValues {
  kind: PayKind;
  document: LookupOption | null;
  amount: string;
  date: string;
  mode: string;
  reference: string;
}

export function PaymentForm({
  target,
  onClose,
  onSaved,
}: {
  /** The bill or invoice to pay; none asks for one. */
  target: { doctype: PayKind; doc: Bill | Invoice } | null;
  onClose: () => void;
  onSaved: (payment: Payment) => void;
}) {
  useReturnFocus();
  const [picked, setPicked] = useState<{ doctype: PayKind; doc: Bill | Invoice } | null>(null);
  const fillAmount = useRef(false);
  const [initial] = useState<PaymentValues>(() => ({
    kind: target?.doctype ?? "bill",
    document: null,
    amount: target ? formatDecimal(target.doc.outstanding.amount, locale()) : "",
    date: todayDate(),
    mode: "",
    reference: "",
  }));
  const form = useForm({
    formKey: formKey("erp", "payment", target ? `${target.doctype}-${target.doc.id}` : "new"),
    initial,
    rules: {
      kind: { required: !target, label: "Payment" },
      document: target ? undefined : { required: true },
      amount: { ...amount, label: "Amount" },
      date: day,
    },
    onSubmit: (values: PaymentValues) => {
      const chosen = target ?? (picked && picked.doctype === values.kind && picked.doc.id === values.document?.id ? picked : null);
      if (!chosen) throw new Error(values.kind === "bill" ? "The bill is still loading; try again in a moment." : "The invoice is still loading; try again in a moment.");
      const value = parseDecimal(values.amount, locale()) ?? undefined;
      return erpApi.pay(chosen.doctype, chosen.doc.id, { amount: value, date: values.date || undefined, mode: values.mode || undefined, reference: trimmed(values.reference) });
    },
    onSuccess: (payment) => onSaved(payment),
  });
  const { kind } = form.values;
  const documentId = form.values.document?.id ?? null;
  const { set, fail } = form;
  const failRef = useRef(fail);
  useEffect(() => {
    failRef.current = fail;
  });
  useEffect(() => {
    if (target || !documentId) return;
    let live = true;
    const load = kind === "bill" ? erpApi.get("bill", documentId) : erpApi.get("invoice", documentId);
    load.then(
      (doc) => {
        if (!live) return;
        setPicked({ doctype: kind, doc });
        if (fillAmount.current) set("amount", formatDecimal(doc.outstanding.amount, locale()));
        fillAmount.current = false;
      },
      (error: unknown) => {
        if (live) failRef.current(error);
      },
    );
    return () => {
      live = false;
    };
  }, [target, documentId, kind, set]);
  const searchOpen = async (query: string): Promise<LookupOption[]> => {
    const found = kind === "bill" ? await erpApi.list("bill", { status: "unpaid", q: query, limit: 20 }) : await erpApi.list("invoice", { status: "unpaid", q: query, limit: 20 });
    return found.items.map((doc) => ({
      id: doc.id,
      label: `${doc.id} · ${"supplier_name" in doc ? doc.supplier_name : doc.customer_name}`,
      detail: `${formatMoney(doc.outstanding, locale())} outstanding`,
    }));
  };
  const chosen = target ?? (picked && picked.doctype === kind && picked.doc.id === documentId ? picked : null);
  const outward = (chosen?.doctype ?? kind) === "bill";
  const currency = chosen?.doc.outstanding.currency;
  const choose = (next: PayKind) => form.patch({ kind: next, document: null });
  return (
    <FormDialog
      form={form}
      title={chosen ? (outward ? `Pay ${chosen.doc.id}` : `Record payment for ${chosen.doc.id}`) : "Record a payment"}
      submit={outward ? "Pay" : "Record payment"}
      onClose={onClose}
      className="erp-form erp-form-box"
    >
      {target ? (
        <p className="erp-muted" style={{ margin: 0 }}>
          {"supplier_name" in target.doc ? target.doc.supplier_name : target.doc.customer_name} · {formatMoney(target.doc.outstanding, locale())} outstanding
        </p>
      ) : (
        <>
          <FieldGroup name="kind" label="Payment" className="erp-choice">
            {(field) => (
              <>
                <label>
                  <input type="radio" name="kind" checked={kind === "bill"} onChange={() => choose("bill")} {...firstRadio(field)} />
                  We paid a supplier
                </label>
                <label>
                  <input type="radio" name="kind" checked={kind === "invoice"} onChange={() => choose("invoice")} />A customer paid us
                </label>
              </>
            )}
          </FieldGroup>
          <LookupField
            key={kind}
            name="document"
            label={kind === "bill" ? "Bill" : "Invoice"}
            search={searchOpen}
            placeholder={kind === "bill" ? "Search unpaid bills" : "Search unpaid invoices"}
            onPick={(option) => {
              fillAmount.current = option !== null;
            }}
          />
        </>
      )}
      <div className="erp-form__grid">
        <TextField
          name="amount"
          label={currency ? `Amount (${currency})` : "Amount"}
          hint={chosen ? "The full amount outstanding, unless you change it." : undefined}
          inputMode="decimal"
          className="erp-field--num"
        />
        <TextField name="date" label="Date" type="date" />
        <SelectField name="mode" label="Mode" options={[{ value: "", label: "Company default" }, ...PAYMENT_MODES.map((value) => ({ value, label: value }))]} />
        <TextField name="reference" label="Reference" hint="A wire or cheque number." />
      </div>
    </FormDialog>
  );
}
