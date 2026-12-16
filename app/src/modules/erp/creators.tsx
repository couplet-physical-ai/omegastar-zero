// "Add new …" for the ERP lookups: a supplier, a customer or an item, each created in its own small form and then
// picked in the lookup that asked. The server checks `erp:write` before it creates any of them (`parties.rs`).
import { type CreateFormProps, type Creator, FormDialog, formKey, TextField, useForm } from "../../ui";
import { erpApi } from "./api";
import { formatMoney, parseDecimal } from "./format";
import { type LookupOption, locale, useDialogFocus } from "./parts";
import { duplicateCodes, price } from "./rules";

const WRITE = "erp:write";

const trimmed = (value: string): string | undefined => value.trim() || undefined;

interface PartyValues {
  name: string;
  group: string;
  email: string;
}

function NewParty({ party, initialText, onCreated, onClose }: CreateFormProps<LookupOption> & { party: "supplier" | "customer" }) {
  useDialogFocus('[name="name"]');
  const form = useForm({
    formKey: formKey("erp", party, "quick"),
    initial: { name: initialText, group: "", email: "" },
    rules: { name: { required: true }, email: { format: "email" } },
    onSubmit: async (values: PartyValues): Promise<LookupOption> => {
      const body = { name: values.name.trim(), group: trimmed(values.group), email: trimmed(values.email) };
      const made = party === "supplier" ? await erpApi.create("supplier", body) : await erpApi.createCustomer(body);
      return { id: made.id, label: made.name, detail: made.group ?? undefined };
    },
    onSuccess: (created) => onCreated(created),
    serverCodes: duplicateCodes("name"),
  });
  return (
    <FormDialog form={form} title={`New ${party}`} submit={`Add ${party}`} onClose={onClose} className="erp-form">
      <TextField name="name" label="Name" autoComplete="off" />
      <TextField name="group" label="Group" hint={party === "supplier" ? "Such as Raw Material or Services." : "Such as Commercial."} />
      <TextField name="email" label="Billing email" type="email" autoComplete="off" />
    </FormDialog>
  );
}

function NewSupplier(props: CreateFormProps<LookupOption>) {
  return <NewParty party="supplier" {...props} />;
}

function NewCustomer(props: CreateFormProps<LookupOption>) {
  return <NewParty party="customer" {...props} />;
}

interface ItemValues {
  code: string;
  name: string;
  rate: string;
}

function NewItem({ initialText, onCreated, onClose }: CreateFormProps<LookupOption>) {
  useDialogFocus('[name="code"]');
  const form = useForm({
    formKey: formKey("erp", "item", "quick"),
    initial: { code: initialText.toUpperCase().replace(/\s+/g, "-"), name: initialText, rate: "" },
    rules: { code: { required: true, label: "Item code" }, name: { required: true }, rate: price },
    onSubmit: async (values: ItemValues): Promise<LookupOption> => {
      const rate = values.rate.trim() ? (parseDecimal(values.rate, locale()) ?? undefined) : undefined;
      const item = await erpApi.create("item", { code: values.code.trim(), name: values.name.trim(), rate });
      return { id: item.id, label: item.name, detail: [item.id, item.rate ? formatMoney(item.rate, locale()) : null].filter(Boolean).join(" · ") };
    },
    onSuccess: (created) => onCreated(created),
    serverCodes: duplicateCodes("code"),
  });
  return (
    <FormDialog form={form} title="New item" submit="Add item" onClose={onClose} className="erp-form">
      <TextField name="code" label="Item code" mono autoComplete="off" hint="Short and unique; it cannot change later." />
      <TextField name="name" label="Name" autoComplete="off" />
      <TextField name="rate" label="Standard price" inputMode="decimal" className="erp-field--num" />
    </FormDialog>
  );
}

export const supplierCreator: Creator<LookupOption> = { noun: "supplier", permission: WRITE, Form: NewSupplier };
export const customerCreator: Creator<LookupOption> = { noun: "customer", permission: WRITE, Form: NewCustomer };
export const itemCreator: Creator<LookupOption> = { noun: "item", permission: WRITE, Form: NewItem };
