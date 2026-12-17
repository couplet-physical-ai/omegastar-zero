import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";

import { ApiError } from "../../api/client";
import { useLoad } from "../../shell/useLoad";
import { Button, FormDialog, Icon, IconButton, Skeleton, useForm, useToast } from "../../ui";
import { type Deletable, type DocTypes, type Party, erpApi } from "./api";
import { compareDecimals, formatDate, formatLongDate, formatMoney, formatNumber, todayDate } from "./format";
import { BillForm, CustomerForm, InvoiceForm, ItemForm, PaymentForm, PurchaseOrderForm, SupplierForm } from "./forms";
import { DOCTYPE_TAB, LIST_KINDS } from "./kinds";
import { LinkedPanel } from "./links";
import { Confirm, KeyValues, Status, errorText, locale } from "./parts";
import type { Bill, Customer, DoctypeSlug, ErpInfo, Invoice, Item, Line, Payment, PurchaseOrder, Supplier } from "./types";

type Action = "submit" | "cancel" | "receive" | "approve" | "reject" | "disable" | "enable";
type FormKind = "edit" | "bill" | "pay" | "delete";

const isParty = (doctype: DoctypeSlug): doctype is Party => doctype === "supplier" || doctype === "customer" || doctype === "item";

export interface DetailProps {
  info: ErpInfo;
  doctype: DoctypeSlug;
  id: string;
  /** Bumps when something else changed the books, so the panel loads again. */
  version: number;
  onClose: () => void;
  /** Something here changed the books: the list loads again. */
  onChanged: () => void;
  /** Opens another document, such as the bill made from this order. */
  onOpen: (doctype: DoctypeSlug, id: string) => void;
}

export const deskLink = (url: string | null | undefined): ReactNode =>
  url ? (
    <a className="erp-desk-link" href={url} target="_blank" rel="noreferrer noopener">
      Open in ERPNext
      <Icon name="globe" size={12} />
      <span className="erp-sr"> (opens in a new tab)</span>
    </a>
  ) : null;

function Lines({ lines, received }: { lines: readonly Line[]; received?: boolean }) {
  const loc = locale();
  return (
    <ul className="erp-lines">
      {lines.map((line, index) => (
        <li key={`${line.item}-${index}`}>
          <span className="erp-lines__name">{line.item_name || line.item}</span>
          <span className="erp-num">{formatMoney(line.amount, loc)}</span>
          <span className="erp-lines__calc">
            {formatNumber(line.qty, loc)} {line.uom} × {formatMoney(line.rate, loc)}
            {received && line.received_qty !== undefined ? ` · ${formatNumber(line.received_qty, loc)} received` : ""}
          </span>
        </li>
      ))}
    </ul>
  );
}

function Section({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="erp-section" aria-label={title}>
      <div className="erp-section__head">
        <h3 className="erp-section__title">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

const outstandingOf = (doc: Bill | Invoice): boolean => compareDecimals(doc.outstanding.amount, "0") > 0;

/** What the caller may do with this document now, given its state and their ERP role. */
export function actionsFor(doctype: DoctypeSlug, doc: DocTypes[DoctypeSlug], info: ErpInfo): { actions: Action[]; forms: FormKind[] } {
  const can = info.can;
  const role = doctype === "purchase_order" || doctype === "supplier" || doctype === "item" ? can.purchase || can.admin : can.accounts || can.admin;
  const actions: Action[] = [];
  const forms: FormKind[] = [];
  if (isParty(doctype)) {
    if (role) {
      actions.push((doc as Supplier).disabled ? "enable" : "disable");
      forms.push("edit", "delete");
    }
    return { actions, forms };
  }
  const state = (doc as PurchaseOrder).state;
  const pending = (doc as PurchaseOrder).workflow_state === "Pending";
  if (state === "draft") {
    if (pending && can.approve) actions.push("approve", "reject");
    if (role && doctype !== "payment") forms.push("edit", "delete");
    if (role && !pending && doctype !== "payment") actions.push("submit");
  } else if (state === "submitted") {
    if (doctype === "purchase_order") {
      const po = doc as PurchaseOrder;
      if (role && po.received_percent < 100) actions.push("receive");
      if ((can.accounts || can.admin) && po.billed_percent < 100) forms.push("bill");
    }
    if ((doctype === "bill" || doctype === "invoice") && role && outstandingOf(doc as Bill)) forms.push("pay");
    if (role) actions.push("cancel");
  }
  return { actions, forms };
}

function Facts({ doctype, doc, onOpen }: { doctype: DoctypeSlug; doc: DocTypes[DoctypeSlug]; onOpen: DetailProps["onOpen"] }) {
  const loc = locale();
  const open = (type: DoctypeSlug, id: string) => (
    <button type="button" className="erp-inline-link erp-mono" onClick={() => onOpen(type, id)}>
      {id}
    </button>
  );
  if (doctype === "purchase_order") {
    const po = doc as PurchaseOrder;
    return (
      <KeyValues
        rows={[
          ["Supplier", po.supplier_name],
          ["Ordered", formatLongDate(po.date, loc)],
          ["Required by", formatLongDate(po.required_by, loc)],
          ["Received", `${formatNumber(po.received_percent, loc)}%`],
          ["Billed", `${formatNumber(po.billed_percent, loc)}%`],
          ["Created by", po.owner.name],
          ["Notes", po.notes],
        ]}
      />
    );
  }
  if (doctype === "bill") {
    const bill = doc as Bill;
    return (
      <KeyValues
        rows={[
          ["Supplier", bill.supplier_name],
          ["Their invoice", bill.bill_no],
          ["Bill date", formatLongDate(bill.bill_date, loc)],
          ["Due", formatLongDate(bill.due_date, loc)],
          ["Outstanding", <span key="outstanding" className="erp-num">{formatMoney(bill.outstanding, loc)}</span>],
          ["Purchase order", bill.purchase_order ? open("purchase_order", bill.purchase_order) : null],
          ["Receipts", bill.receipts.length ? <span key="receipts" className="erp-mono">{bill.receipts.join(", ")}</span> : null],
          ["Created by", bill.owner.name],
        ]}
      />
    );
  }
  if (doctype === "invoice") {
    const invoice = doc as Invoice;
    return (
      <KeyValues
        rows={[
          ["Customer", invoice.customer_name],
          ["Their reference", invoice.customer_ref],
          ["Invoice date", formatLongDate(invoice.posting_date, loc)],
          ["Due", formatLongDate(invoice.due_date, loc)],
          ["Outstanding", <span key="outstanding" className="erp-num">{formatMoney(invoice.outstanding, loc)}</span>],
          ["Created by", invoice.owner.name],
        ]}
      />
    );
  }
  if (doctype === "payment") {
    const payment = doc as Payment;
    return (
      <KeyValues
        rows={[
          [payment.type === "pay" ? "Paid to" : "Received from", payment.party_name],
          ["Date", formatLongDate(payment.date, loc)],
          ["Mode", payment.mode],
          ["Reference", payment.reference],
          ["For", payment.references.length ? <span key="for" className="erp-sub">{payment.references.map((ref) => <span key={ref.id}>{open(ref.doctype, ref.id)} <span className="erp-muted">{formatMoney(ref.allocated, loc)}</span></span>)}</span> : null],
          ["Recorded by", payment.owner.name],
        ]}
      />
    );
  }
  if (doctype === "customer") {
    const customer = doc as Customer;
    return (
      <KeyValues
        rows={[
          ["Group", customer.group],
          ["Currency", customer.currency],
          ["Outstanding", customer.outstanding ? <span key="outstanding" className="erp-num">{formatMoney(customer.outstanding, loc)}</span> : null],
          ["Billing email", customer.email ? <a key="email" className="erp-inline-link" href={`mailto:${customer.email}`}>{customer.email}</a> : null],
          ["Disabled", customer.disabled ? "Yes" : null],
        ]}
      />
    );
  }
  if (doctype === "supplier") {
    const supplier = doc as Supplier;
    return (
      <KeyValues
        rows={[
          ["Group", supplier.group],
          ["Currency", supplier.currency],
          ["Outstanding", supplier.outstanding ? <span key="outstanding" className="erp-num">{formatMoney(supplier.outstanding, loc)}</span> : null],
          ["Billing email", supplier.email ? <a key="email" className="erp-inline-link" href={`mailto:${supplier.email}`}>{supplier.email}</a> : null],
          ["Phone", supplier.phone],
          ["Country", supplier.country],
          ["Tax id", supplier.tax_id],
          ["Disabled", supplier.disabled ? "Yes" : null],
        ]}
      />
    );
  }
  const item = doc as Item;
  return (
    <KeyValues
      rows={[
        ["Code", <span key="code" className="erp-mono">{item.id}</span>],
        ["Group", item.group],
        ["Unit", item.uom],
        ["Standard price", item.rate ? <span key="rate" className="erp-num">{formatMoney(item.rate, loc)}</span> : null],
        ["Stock", item.is_stock_item ? "Kept in stock" : "Not a stock item"],
        ["Description", item.description],
        ["Disabled", item.disabled ? "Yes" : null],
      ]}
    />
  );
}

const CONFIRM_COPY: Record<Action, { title: (noun: string, id: string) => string; confirm: (noun: string) => string; back: string; danger: boolean }> = {
  submit: { title: (noun, id) => `Submit ${noun} ${id}?`, confirm: (noun) => `Submit ${noun}`, back: "Keep draft", danger: false },
  cancel: { title: (noun, id) => `Cancel ${noun} ${id}?`, confirm: (noun) => `Cancel ${noun}`, back: `Keep it`, danger: true },
  receive: { title: (_noun, id) => `Receive everything on ${id}?`, confirm: () => "Receive", back: "Not yet", danger: false },
  approve: { title: (noun, id) => `Approve ${noun} ${id}?`, confirm: () => "Approve", back: "Not now", danger: false },
  reject: { title: (noun, id) => `Reject ${noun} ${id}?`, confirm: () => "Reject", back: "Not now", danger: true },
  disable: { title: (noun, id) => `Disable ${noun} ${id}?`, confirm: (noun) => `Disable ${noun}`, back: "Keep it", danger: false },
  enable: { title: (noun, id) => `Enable ${noun} ${id}?`, confirm: (noun) => `Enable ${noun}`, back: "Not now", danger: false },
};

function confirmBody(action: Action, doctype: DoctypeSlug, doc: DocTypes[DoctypeSlug]): ReactNode {
  const total = "total" in doc ? formatMoney(doc.total, locale()) : "amount" in doc ? formatMoney(doc.amount, locale()) : "";
  switch (action) {
    case "submit":
      return (
        <>
          <p>Submitting posts {total} to the books. A submitted document can no longer be edited.</p>
          <p>To undo it later you cancel it, which posts a reversing entry.</p>
        </>
      );
    case "cancel":
      return (
        <>
          <p>Cancelling reverses {total} in the books. The document stays, marked cancelled, and cannot be submitted again.</p>
          {doctype === "bill" || doctype === "invoice" ? <p>Cancel its payments first if it has any.</p> : null}
        </>
      );
    case "receive":
      return <p>This records a purchase receipt for every line still to receive, at today's date.</p>;
    case "approve":
      return <p>Approving submits it and posts {total} to the books.</p>;
    case "reject":
      return <p>Rejecting sends it back to its author as a draft. Nothing is posted.</p>;
    case "disable":
      return <p>It stays on the documents that already name it, and is no longer offered for new ones. You can enable it again.</p>;
    case "enable":
      return <p>It is offered for new documents again.</p>;
  }
}

/**
 * Deletes a draft (a plain confirm) or a supplier, customer or item (its id typed).
 * When documents use the record, the books keep it: `onLinked` gets their reason so the panel can offer Disable.
 */
function DeleteDialog({
  doctype,
  id,
  noun,
  name,
  onClose,
  onDeleted,
  onLinked,
}: {
  doctype: Deletable;
  id: string;
  noun: string;
  name: string;
  onClose: () => void;
  onDeleted: () => void;
  onLinked: (reason: string) => void;
}) {
  const party = isParty(doctype);
  const form = useForm({
    formKey: null,
    initial: {},
    onSubmit: async (): Promise<string | null> => {
      try {
        await erpApi.remove(doctype, id);
        return null;
      } catch (failure) {
        if (party && failure instanceof ApiError && failure.code === "erp_linked") return failure.message;
        throw failure;
      }
    },
    onSuccess: (linked) => (linked === null ? onDeleted() : onLinked(linked)),
  });
  return (
    <FormDialog
      danger
      form={form}
      title={`Delete ${noun} ${name}?`}
      description={
        party
          ? `${name} disappears from the books. If a document already names it, the books keep it and you can disable it instead.`
          : `The draft disappears from the books. Nothing was posted, so nothing is reversed.`
      }
      submit={`Delete ${noun}`}
      confirm={party ? { text: id } : undefined}
      onClose={onClose}
    />
  );
}

export function DetailPanel({ info, doctype, id, version, onClose, onChanged, onOpen }: DetailProps) {
  const toast = useToast();
  const [round, setRound] = useState(0);
  const loaded = useLoad(() => erpApi.get(doctype, id), `${doctype}/${id}/${version}/${round}`);
  const [confirm, setConfirm] = useState<Action | null>(null);
  const [form, setForm] = useState<FormKind | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const kind = LIST_KINDS[DOCTYPE_TAB[doctype]];
  const doc = loaded.data?.id === id ? loaded.data : undefined;

  useEffect(() => {
    heading.current?.focus();
  }, []);

  const changed = () => {
    setRound((n) => n + 1);
    onChanged();
  };

  const [linked, setLinked] = useState<string | null>(null);

  const run = async (action: Action) => {
    if (!doc) return;
    if (action === "disable" || action === "enable") await erpApi.setDisabled(doctype as Party, id, action === "disable");
    else if (action === "submit") await erpApi.submit(doctype as "bill", id);
    else if (action === "cancel") await erpApi.cancel(doctype as "bill", id);
    else if (action === "receive") await erpApi.receive(id);
    else await erpApi.act(doctype, id, action === "approve" ? "Approve" : "Reject");
    const done: Record<Action, string> = {
      submit: "submitted",
      cancel: "cancelled",
      receive: "received",
      approve: "approved",
      reject: "rejected",
      disable: "disabled",
      enable: "enabled",
    };
    toast({ message: `${id} ${done[action]}`, tone: "ok" });
    changed();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    if ((event.target as HTMLElement).closest("dialog")) return;
    event.preventDefault();
    onClose();
  };

  const title = doc ? ("name" in doc && isParty(doctype) ? doc.name : doc.id) : id;
  const { actions, forms } = doc ? actionsFor(doctype, doc, info) : { actions: [], forms: [] };
  const amount = doc && "total" in doc ? doc.total : doc && "amount" in doc ? doc.amount : null;
  const loc = locale();
  const party =
    doc && "supplier_name" in doc ? doc.supplier_name : doc && "customer_name" in doc ? doc.customer_name : doc && "party_name" in doc ? doc.party_name : null;
  const due = doc && "due_date" in doc && doc.due_date ? doc.due_date : null;
  const overdue = Boolean(due && doc && "outstanding" in doc && outstandingOf(doc as Bill) && due < todayDate() && (doc as Bill).state === "submitted");
  const copy = confirm ? CONFIRM_COPY[confirm] : null;

  return (
    <aside className="erp-card erp-panel" aria-labelledby="erp-panel-title" onKeyDown={onKeyDown}>
      <div className="erp-panel__head">
        <div className="erp-panel__top">
          <h2 className="erp-panel__title" id="erp-panel-title" tabIndex={-1} ref={heading}>
            <span className="erp-sr">{kind.noun} </span>
            {title}
          </h2>
          <IconButton icon="close" size="sm" label="Close details" onClick={onClose} />
        </div>
        {doc ? (
          <>
            <div className="erp-panel__meta">
              {"state" in doc ? <Status doc={doc} /> : null}
              {party && doctype !== "supplier" ? <span>{party}</span> : null}
              {doctype === "item" ? <span className="erp-mono">{doc.id}</span> : null}
              {due ? <span className={overdue ? "erp-overdue" : undefined}>{overdue ? "Overdue since" : "Due"} {formatDate(due, loc)}</span> : null}
            </div>
            {amount ? <div className="erp-panel__total">{formatMoney(amount, loc)}</div> : null}
            {actions.length || forms.length ? (
              <div className="erp-panel__actions" role="group" aria-label="Actions">
                {actions.includes("approve") ? <Button variant="primary" size="sm" icon="check" onClick={() => setConfirm("approve")}>Approve</Button> : null}
                {actions.includes("reject") ? <Button size="sm" onClick={() => setConfirm("reject")}>Reject</Button> : null}
                {forms.includes("pay") ? (
                  <Button variant="primary" size="sm" onClick={() => setForm("pay")}>
                    {doctype === "bill" ? "Pay" : "Record payment"}
                  </Button>
                ) : null}
                {actions.includes("submit") ? <Button variant="primary" size="sm" onClick={() => setConfirm("submit")}>Submit</Button> : null}
                {actions.includes("receive") ? <Button size="sm" variant={forms.includes("bill") ? "default" : "primary"} onClick={() => setConfirm("receive")}>Receive</Button> : null}
                {forms.includes("bill") ? <Button size="sm" onClick={() => setForm("bill")}>Create bill</Button> : null}
                {forms.includes("edit") ? <Button size="sm" onClick={() => setForm("edit")}>Edit</Button> : null}
                {actions.includes("cancel") ? <Button size="sm" variant="ghost" onClick={() => setConfirm("cancel")}>Cancel {kind.noun}</Button> : null}
                {actions.includes("disable") ? <Button size="sm" onClick={() => setConfirm("disable")}>Disable</Button> : null}
                {actions.includes("enable") ? <Button size="sm" onClick={() => setConfirm("enable")}>Enable</Button> : null}
                {forms.includes("delete") ? <Button size="sm" variant="ghost" icon="trash" onClick={() => setForm("delete")}>Delete</Button> : null}
              </div>
            ) : null}
            {deskLink(doc.desk_url)}
          </>
        ) : null}
      </div>
      {loaded.error && !doc ? (
        <div className="erp-error" role="alert">
          <span>{loaded.error.status === 404 ? `${id} was not found. It may have been deleted.` : errorText(loaded.error)}</span>
          {loaded.error.status === 404 ? null : <Button size="sm" onClick={loaded.reload}>Try again</Button>}
        </div>
      ) : !doc ? (
        <div className="erp-skeleton" aria-busy="true" aria-label="Loading">
          <Skeleton width="40%" height={22} />
          <Skeleton height={12} />
          <Skeleton height={12} />
          <Skeleton width="70%" height={12} />
        </div>
      ) : (
        <>
          <Section title="Details">
            <Facts doctype={doctype} doc={doc} onOpen={onOpen} />
          </Section>
          {"lines" in doc && doc.lines?.length ? (
            <Section title="Lines">
              <Lines lines={doc.lines} received={doctype === "purchase_order"} />
            </Section>
          ) : null}
          <LinkedPanel doctype={doctype} id={id} canEdit />
        </>
      )}
      {doc && confirm && copy ? (
        <Confirm
          title={copy.title(kind.noun, id)}
          confirm={copy.confirm(kind.noun)}
          back={copy.back}
          danger={copy.danger}
          onConfirm={() => run(confirm)}
          onClose={() => setConfirm(null)}
        >
          {confirmBody(confirm, doctype, doc)}
        </Confirm>
      ) : null}
      {doc && form === "delete" && doctype !== "payment" ? (
        <DeleteDialog
          doctype={doctype}
          id={id}
          noun={kind.noun}
          name={title}
          onClose={() => setForm(null)}
          onDeleted={() => {
            setForm(null);
            toast({ message: `${title} deleted`, tone: "ok" });
            onChanged();
            onClose();
          }}
          onLinked={(reason) => {
            setForm(null);
            setLinked(reason);
          }}
        />
      ) : null}
      {doc && linked !== null ? (
        <Confirm
          title={`${title} is in use`}
          confirm={`Disable ${kind.noun}`}
          back="Keep it"
          onConfirm={() => run("disable")}
          onClose={() => setLinked(null)}
        >
          <p>{linked}</p>
          <p>Disabling keeps it on those documents and stops it being offered for new ones.</p>
        </Confirm>
      ) : null}
      {doc ? <Forms info={info} doctype={doctype} doc={doc} form={form} onClose={() => setForm(null)} onSaved={(message, open) => {
        setForm(null);
        toast({ message, tone: "ok" });
        changed();
        if (open) onOpen(open.doctype, open.id);
      }} /> : null}
    </aside>
  );
}

function Forms({
  info,
  doctype,
  doc,
  form,
  onClose,
  onSaved,
}: {
  info: ErpInfo;
  doctype: DoctypeSlug;
  doc: DocTypes[DoctypeSlug];
  form: FormKind | null;
  onClose: () => void;
  onSaved: (message: string, open?: { doctype: DoctypeSlug; id: string }) => void;
}) {
  if (!form) return null;
  const done = (saved: { id: string }) => onSaved(`${saved.id} saved`);
  if (form === "pay" && (doctype === "bill" || doctype === "invoice")) {
    return <PaymentForm target={{ doctype, doc: doc as Bill | Invoice }} onClose={onClose} onSaved={(payment) => onSaved(`Payment ${payment.id} recorded`)} />;
  }
  if (form === "bill" && doctype === "purchase_order") {
    return (
      <BillForm info={info} fromPo={doc as PurchaseOrder} onClose={onClose} onSaved={(saved) => onSaved(`Bill ${saved.id} drafted`, { doctype: "bill", id: saved.id })} />
    );
  }
  if (form !== "edit") return null;
  switch (doctype) {
    case "purchase_order":
      return <PurchaseOrderForm info={info} existing={doc as PurchaseOrder} onClose={onClose} onSaved={done} />;
    case "bill":
      return <BillForm info={info} existing={doc as Bill} onClose={onClose} onSaved={done} />;
    case "invoice":
      return <InvoiceForm info={info} existing={doc as Invoice} onClose={onClose} onSaved={done} />;
    case "supplier":
      return <SupplierForm info={info} existing={doc as Supplier} onClose={onClose} onSaved={(saved) => onSaved(`${saved.name} saved`)} />;
    case "customer":
      return <CustomerForm info={info} existing={doc as Customer} onClose={onClose} onSaved={(saved) => onSaved(`${saved.name} saved`)} />;
    case "item":
      return <ItemForm info={info} existing={doc as Item} onClose={onClose} onSaved={done} />;
    default:
      return null;
  }
}
