// @vitest-environment happy-dom
import axe from "axe-core";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../../api/client";
import { type SelectOption } from "../controls";
import { type CreateFormProps, type Creator, PermissionsProvider } from "./create";
import type { PersonRef } from "../peopleSearch";
import { CheckboxField, FieldGroup, Form, FormActions, FormDialog, PickerField, SecretField, SelectField, TextAreaField, TextField } from "./Form";
import { formFailure } from "./errors";
import { unmarkedFields } from "./testing";
import { type FormApi, useForm } from "./useForm";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement;

async function render(node: React.ReactNode): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(node));
  return host;
}

async function unmount() {
  await act(async () => root?.unmount());
  root = null;
  host.remove();
}

/** Types into a React-controlled field the way a browser does: set the value, then fire `input`. */
async function type(field: Element | null, value: string) {
  const element = field as HTMLInputElement | HTMLTextAreaElement;
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function choose(select: Element | null, value: string) {
  const element = select as HTMLSelectElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function click(element: Element | null) {
  await act(async () => {
    (element as HTMLElement).click();
  });
}

async function submit(form: Element | null) {
  await act(async () => {
    (form as HTMLFormElement).requestSubmit();
  });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

const field = (name: string) => host.querySelector(`[name="${name}"]`) as HTMLInputElement;
const errorOf = (input: HTMLElement) =>
  (input.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id))
    .find((element) => element?.classList.contains("ui-field__error"))?.textContent ?? null;
const stored = () => Object.entries(sessionStorage).filter(([key]) => key.startsWith("omz.draft.")).map(([, value]) => value).join("\n");

interface Person extends Record<string, unknown> {
  name: string;
  email: string;
  title: string;
  departmentId: string;
  password: string;
  apiToken: string;
  notes: string;
  admin: boolean;
}

const EMPTY: Person = { name: "", email: "", title: "", departmentId: "", password: "", apiToken: "", notes: "", admin: false };
const DEPARTMENTS: SelectOption[] = [
  { value: "", label: "No department" },
  { value: "d1", label: "Engineering" },
];

function PersonForm({ send, onCancel, departments = DEPARTMENTS }: { send: (values: Person) => Promise<unknown>; onCancel?: () => void; departments?: SelectOption[] }) {
  const form = useForm<Person>({
    formKey: "people/add",
    initial: EMPTY,
    rules: { name: { required: true, maxLength: 200 }, email: { required: true, format: "email" }, title: { maxLength: 10 } },
    onSubmit: send,
    serverFields: { department_id: "departmentId" },
    afterSuccess: "reset",
  });
  return (
    <Form form={form} aria-label="Add person">
      <TextField name="name" label="Name" />
      <TextField name="email" label="Email" type="email" />
      <TextField name="title" label="Job title" hint="As people know it" />
      <SelectField name="departmentId" label="Department" options={departments} create={departmentCreator} />
      <SecretField name="password" label="Password" />
      <TextField name="apiToken" label="Token" />
      <TextAreaField name="notes" label="Notes" />
      <CheckboxField name="admin" label="Admin" />
      <FormActions submit="Add person" onCancel={onCancel} />
    </Form>
  );
}

function NewDepartment({ initialText, onCreated, onClose }: CreateFormProps<SelectOption>) {
  const form = useForm<{ name: string }, SelectOption>({
    formKey: "people/department/new",
    initial: { name: initialText },
    rules: { name: { required: true } },
    onSubmit: async (values) => ({ value: "d-new", label: values.name.trim() }),
    onSuccess: (created) => onCreated(created),
  });
  return (
    <FormDialog form={form} title="New department" submit="Create department" onClose={onClose}>
      <TextField name="name" label="Name" />
    </FormDialog>
  );
}

const departmentCreator: Creator<SelectOption> = { noun: "department", permission: "people:write", Form: NewDepartment };

function Headless() {
  const form = useForm({ formKey: "auth/plain", initial: { login: "", phrase: "" }, onSubmit: () => undefined });
  return (
    <form {...form.formProps}>
      <input {...form.input("login")} />
      <input type="password" {...form.input("phrase")} />
    </form>
  );
}

function Opener() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      {open ? <DialogForm onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function DialogForm({ onClose }: { onClose: () => void }) {
  const form: FormApi<{ title: string }> = useForm({ formKey: "tasks/new", initial: { title: "" }, onSubmit: () => Promise.reject(new ApiError(500, "internal_error", "boom")) });
  return (
    <FormDialog form={form} title="New task" submit="Create" onClose={onClose}>
      <TextField name="title" label="Title" />
    </FormDialog>
  );
}

function NewPerson({ initialText, onCreated, onClose }: CreateFormProps<PersonRef>) {
  const form = useForm({
    formKey: "people/new-inline",
    initial: { name: initialText, email: "" },
    rules: { name: { required: true }, email: { required: true, format: "email" } },
    onSubmit: async (values: { name: string; email: string }): Promise<PersonRef> => ({ id: "p-new", name: values.name, email: values.email, photo_url: "" }),
    onSuccess: (person) => onCreated(person),
  });
  return (
    <FormDialog form={form} title="New person" submit="Add person" onClose={onClose}>
      <TextField name="name" label="Name" />
      <TextField name="email" label="Email" />
    </FormDialog>
  );
}

const personCreator: Creator<PersonRef> = { noun: "person", permission: "people:write", Form: NewPerson };

function Task() {
  const form = useForm({ formKey: "tasks/assign", initial: { title: "Ship it", owner: "" }, onSubmit: () => undefined });
  return (
    <Form form={form}>
      <TextField name="title" label="Title" />
      <PickerField name="owner" label="Owner" multiple={false} create={personCreator} source={() => Promise.resolve([])} />
    </Form>
  );
}

function showModal(this: HTMLDialogElement) {
  this.setAttribute("open", "");
}
function closeDialog(this: HTMLDialogElement) {
  this.removeAttribute("open");
}

beforeEach(() => {
  sessionStorage.clear();
  HTMLDialogElement.prototype.showModal ??= showModal;
  HTMLDialogElement.prototype.close ??= closeDialog;
});

afterEach(async () => {
  if (root) await unmount();
  document.body.innerHTML = "";
});

describe("useForm drafts", () => {
  it("keeps typed values across a remount, as after a reload or Back, and says so", async () => {
    await render(<PersonForm send={() => Promise.resolve()} />);
    await type(field("name"), "Ada Lovelace");
    await type(field("email"), "ada@example.org");
    await choose(field("departmentId"), "d1");
    await unmount();

    await render(<PersonForm send={() => Promise.resolve()} />);
    expect(field("name").value).toBe("Ada Lovelace");
    expect(field("email").value).toBe("ada@example.org");
    expect((field("departmentId") as unknown as HTMLSelectElement).value).toBe("d1");
    expect(host.textContent).toContain("Your unsaved entries are back.");
  });

  it("never writes a secret to storage, while the form still holds it", async () => {
    const send = vi.fn(() => Promise.reject(new ApiError(503, "db_busy", "the database is busy")));
    await render(<PersonForm send={send} />);
    await type(field("name"), "Ada");
    await type(field("email"), "ada@example.org");
    await type(field("password"), "correct horse");
    await type(field("apiToken"), "tok-123");
    await submit(host.querySelector("form"));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ password: "correct horse", apiToken: "tok-123" }));
    expect(stored()).toContain("Ada");
    expect(stored()).not.toContain("correct horse");
    expect(stored()).not.toContain("tok-123");
    await unmount();
    await render(<PersonForm send={send} />);
    expect(field("name").value).toBe("Ada");
    expect(field("password").value).toBe("");
  });

  it("keeps a password input out of storage even without a secret flag", async () => {
    await render(<Headless />);
    await type(field("login"), "ada");
    await type(field("phrase"), "s3cret-words");
    expect(stored()).toContain("ada");
    expect(stored()).not.toContain("s3cret-words");
  });

  it("forgets the draft and clears the form after a successful submit", async () => {
    const send = vi.fn(() => Promise.resolve({ id: "p1" }));
    await render(<PersonForm send={send} />);
    await type(field("name"), "Ada");
    await type(field("email"), "ada@example.org");
    expect(stored()).toContain("Ada");
    await submit(host.querySelector("form"));
    expect(send).toHaveBeenCalledOnce();
    expect(stored()).toBe("");
    expect(field("name").value).toBe("");
  });

  it("forgets the draft on Cancel", async () => {
    const cancel = vi.fn();
    await render(<PersonForm send={() => Promise.resolve()} onCancel={cancel} />);
    await type(field("name"), "Ada");
    await click([...host.querySelectorAll("button")].find((button) => button.textContent === "Cancel") ?? null);
    expect(cancel).toHaveBeenCalledOnce();
    expect(stored()).toBe("");
    expect(field("name").value).toBe("");
  });
});

describe("checks on the form page", () => {
  it("marks every label Required or Optional from the rules, and the control required", async () => {
    await render(<PersonForm send={() => Promise.resolve()} />);
    const label = (name: string) => host.querySelector(`label[for="${field(name).id}"]`)?.textContent;
    expect(label("name")).toBe("NameRequired");
    expect(label("title")).toBe("Job titleOptional");
    expect(field("name").required).toBe(true);
    expect(field("name").getAttribute("aria-required")).toBe("true");
    expect(field("title").required).toBe(false);
    expect(field("admin").closest("label")?.textContent).toBe("AdminOptional");
    expect(unmarkedFields(host)).toEqual([]);
  });

  it("finds a hand-drawn field whose label has no mark", async () => {
    await render(
      <form>
        <label htmlFor="bare">Bare</label>
        <input id="bare" name="bare" />
        <input name="composer" aria-label="Message" />
      </form>,
    );
    expect(unmarkedFields(host)).toEqual(["bare"]);
  });

  it("shows each problem on its field, lists them at the top and focuses the first, without sending", async () => {
    const send = vi.fn(() => Promise.resolve());
    await render(<PersonForm send={send} />);
    await type(field("email"), "ada@");
    await type(field("title"), "Chief of everything");
    await submit(host.querySelector("form"));
    expect(send).not.toHaveBeenCalled();
    expect(field("name").getAttribute("aria-invalid")).toBe("true");
    expect(errorOf(field("name"))).toBe("Name is required.");
    expect(errorOf(field("email"))).toBe("Enter an email address like name@example.com.");
    expect(document.activeElement).toBe(field("name"));
    const summary = host.querySelector(".ui-form__summary");
    expect(summary?.textContent).toContain("3 fields need a change");
    expect(errorOf(field("title"))).toBe("Job title can be at most 10 characters.");
    expect(summary?.textContent).toContain("Name: Name is required.");
    await type(field("name"), "Ada");
    expect(field("name").hasAttribute("aria-invalid")).toBe(false);
  });

  it("passes axe with errors showing", async () => {
    await render(<PersonForm send={() => Promise.resolve()} />);
    await submit(host.querySelector("form"));
    const result = await axe.run(host, { rules: { "color-contrast": { enabled: false }, region: { enabled: false } } });
    expect(result.violations.map((violation) => violation.id)).toEqual([]);
  });
});

interface Reset extends Record<string, unknown> {
  mine: boolean;
  password: string;
  scopes: string[];
}

function ResetForm({ send }: { send: (values: Reset) => Promise<unknown> }) {
  const form = useForm<Reset>({
    formKey: null,
    initial: { mine: false, password: "", scopes: [] },
    rules: { password: { required: (values) => values.mine, label: "Password" }, scopes: { required: true, requiredMessage: "Pick at least one scope." } },
    onSubmit: send,
  });
  return (
    <Form form={form}>
      <CheckboxField name="mine" label="Type it myself" />
      <SecretField name="password" label="Password" />
      <FieldGroup name="scopes" label="Scopes">
        {(group) => (
          <label>
            <input
              type="checkbox"
              id={group.id}
              aria-describedby={group.describedBy}
              aria-invalid={group.error ? true : undefined}
              checked={(group.value as string[]).includes("read")}
              onChange={(event) => group.onChange(event.target.checked ? ["read"] : [])}
            />
            Read
          </label>
        )}
      </FieldGroup>
      <FormActions submit="Reset" />
    </Form>
  );
}

describe("rules that depend on other values", () => {
  it("needs a field only when another asks for it, and the mark follows", async () => {
    const send = vi.fn(() => Promise.reject(new ApiError(400, "invalid_password", "too weak", "", { password: "Too weak" })));
    await render(<ResetForm send={send} />);
    const passwordLabel = () => host.querySelector(`label[for="${field("password").id}"]`)?.textContent;
    expect(passwordLabel()).toBe("PasswordOptional");
    expect(host.querySelector("legend")?.textContent).toBe("ScopesRequired");
    await click(field("mine"));
    expect(passwordLabel()).toBe("PasswordRequired");
    await submit(host.querySelector("form"));
    expect(send).not.toHaveBeenCalled();
    expect(errorOf(field("password"))).toBe("Password is required.");
    expect(host.querySelector(".ui-field--group .ui-field__error")?.textContent).toBe("Pick at least one scope.");
    await click(field("mine"));
    expect(errorOf(field("password"))).toBeNull();
    await click(host.querySelector('.ui-field--group input'));
    await click(field("mine"));
    await type(field("password"), "abc");
    await submit(host.querySelector("form"));
    expect(errorOf(field("password"))).toBe("Too weak.");
    await click(host.querySelector('.ui-field--group input'));
    expect(errorOf(field("password"))).toBe("Too weak.");
  });
});

describe("server errors", () => {
  it("keep the server's advice with the field it names, and drop hints meant for API callers", () => {
    const advice = formFailure(
      new ApiError(400, "database_unreachable", "cannot connect", "Check the host, port, user and password.", { url: "cannot connect" }),
      new Set(["url"]),
    );
    expect(advice).toEqual({ fields: { url: "Cannot connect. Check the host, port, user and password." }, message: null });
    const two = formFailure(new ApiError(400, "bad", "bad", "Try a smaller file.", { name: "too long", title: "too long" }), new Set(["name", "title"]));
    expect(two.message).toBe("Try a smaller file.");
    const developer = formFailure(
      new ApiError(400, "invalid_name", "bad", "Fix the fields named in error.fields and send the request again.", { name: "bad" }),
      new Set(["name"]),
    );
    expect(developer).toEqual({ fields: { name: "Bad." }, message: null });
    const taken = formFailure(
      new ApiError(409, "already_exists", "nora@example.com already belongs to a person", "Reload the resource and try again."),
      new Set(["email"]),
      { codes: { already_exists: "email" } },
    );
    expect(taken).toEqual({ fields: { email: "nora@example.com already belongs to a person." }, message: null });
  });

  it("puts error.fields on the same form, keeps every value, and Try again sends them again", async () => {
    const send = vi
      .fn<(values: Person) => Promise<unknown>>()
      .mockRejectedValueOnce(new ApiError(400, "unknown_department", "department_id is not a department", "", { department_id: "is not a department" }))
      .mockResolvedValueOnce({ id: "p1" });
    await render(<PersonForm send={send} />);
    await type(field("name"), "Ada");
    await type(field("email"), "ada@example.org");
    await type(field("title"), "Engineer");
    await choose(field("departmentId"), "d1");
    await submit(host.querySelector("form"));
    const department = field("departmentId");
    expect(errorOf(department)).toBe("Is not a department.");
    expect(document.activeElement).toBe(department);
    expect(field("name").value).toBe("Ada");
    expect(field("title").value).toBe("Engineer");
    await submit(host.querySelector("form"));
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toMatchObject({ name: "Ada", title: "Engineer", departmentId: "d1" });
  });

  it("shows a failure that names no field above the form, values intact", async () => {
    await render(<PersonForm send={() => Promise.reject(new ApiError(0, "network_error", "fetch failed"))} />);
    await type(field("name"), "Ada");
    await type(field("email"), "ada@example.org");
    await submit(host.querySelector("form"));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("The server could not be reached");
    expect(field("name").value).toBe("Ada");
  });
});

function DeleteHandbook({ onDelete }: { onDelete: () => void }) {
  const form = useForm({ formKey: null, initial: {}, onSubmit: onDelete });
  return (
    <FormDialog danger form={form} title="Delete Handbook?" description="Every page in it goes too." submit="Delete space" confirm={{ text: "HB" }} onClose={() => undefined} />
  );
}

function UploadDialog() {
  const form = useForm({ formKey: null, initial: { name: "" }, onSubmit: () => undefined });
  return (
    <FormDialog form={form} title="Upload" submit="Save" onClose={() => undefined}>
      <input name="file" type="file" hidden />
      <input name="honeypot" style={{ display: "none" }} />
      <input name="locked" disabled />
      <TextField name="name" label="Name" />
    </FormDialog>
  );
}

describe("dialogs", () => {
  it("start at the first field a person can type in, past hidden and disabled inputs", async () => {
    await render(<UploadDialog />);
    expect(document.activeElement).toBe(field("name"));
  });

  it("ask before deleting in an alertdialog, with the button off until the confirmation is typed", async () => {
    const onDelete = vi.fn();
    await render(<DeleteHandbook onDelete={onDelete} />);
    const dialog = host.querySelector("dialog");
    expect(dialog?.getAttribute("role")).toBe("alertdialog");
    expect(document.getElementById(dialog?.getAttribute("aria-describedby") ?? "")?.textContent).toBe("Every page in it goes too.");
    expect(unmarkedFields(dialog as HTMLElement)).toEqual([]);
    const button = [...host.querySelectorAll("button")].find((each) => each.textContent?.includes("Delete space")) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await type(field("confirm"), "hb");
    expect(button.disabled).toBe(true);
    await type(field("confirm"), "HB");
    expect(button.disabled).toBe(false);
    await submit(host.querySelector("form"));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it("refills a dialog that was closed after a failed save", async () => {
    await render(<Opener />);
    await type(field("title"), "Write the plan");
    await click(host.querySelector("[aria-label='Close']"));
    expect(field("title")).toBeNull();
    await click([...host.querySelectorAll("button")].find((button) => button.textContent === "Open") ?? null);
    expect(field("title").value).toBe("Write the plan");
  });
});

function Live({ title }: { title: string }) {
  const form = useForm({ formKey: "tasks/title/t1", initial: { title }, followInitial: true, onSubmit: () => undefined });
  return (
    <Form form={form}>
      <TextField name="title" label="Title" />
      <button type="button" onClick={() => { form.patch((values) => ({ title: `${values.title}!` })); form.patch((values) => ({ title: `${values.title}?` })); }}>
        Punctuate
      </button>
    </Form>
  );
}

describe("inline editors", () => {
  it("follow the record until the person types, and two changes in one event both land", async () => {
    await render(<Live title="Plan" />);
    await act(async () => root?.render(<Live title="Plan v2" />));
    expect(field("title").value).toBe("Plan v2");
    await click([...host.querySelectorAll("button")].find((button) => button.textContent === "Punctuate") ?? null);
    expect(field("title").value).toBe("Plan v2!?");
    await act(async () => root?.render(<Live title="Plan v3" />));
    expect(field("title").value).toBe("Plan v2!?");
  });
});

describe("Add new … in a list", () => {
  it("is hidden from people who may not create one", async () => {
    await render(<PersonForm send={() => Promise.resolve()} />);
    const options = [...(field("departmentId") as unknown as HTMLSelectElement).options].map((option) => option.textContent);
    expect(options).toEqual(["No department", "Engineering"]);
  });

  it("ends the list, creates in a small form and picks the new one, keeping the form behind", async () => {
    await render(
      <PermissionsProvider can={(permission) => permission === "people:write"}>
        <PersonForm send={() => Promise.resolve()} />
      </PermissionsProvider>,
    );
    await type(field("name"), "Ada");
    const select = field("departmentId") as unknown as HTMLSelectElement;
    expect([...select.options].map((option) => option.textContent).at(-1)).toBe("Add new department…");
    select.focus();
    await choose(select, [...select.options].at(-1)?.value ?? "");
    const dialog = document.body.querySelector("dialog[open]");
    expect(dialog?.textContent).toContain("New department");
    const name = dialog?.querySelector('[name="name"]') ?? null;
    await type(name, "Research");
    await submit(dialog?.querySelector("form") ?? null);
    expect(document.body.querySelector("dialog[open]")).toBeNull();
    expect(select.value).toBe("d-new");
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    expect(document.activeElement).toBe(select);
    expect([...select.options].map((option) => option.textContent)).toContain("Research");
    expect(field("name").value).toBe("Ada");
  });
});

describe("Add new … in the people picker", () => {


  it("offers to add the person typed, picks them, and keeps the rest of the form", async () => {
    await render(
      <PermissionsProvider can={() => true}>
        <Task />
      </PermissionsProvider>,
    );
    const search = host.querySelector('[role="combobox"]') as HTMLInputElement;
    await type(search, "Grace Hopper");
    await act(async () => new Promise((resolve) => setTimeout(resolve, 250)));
    const last = [...host.querySelectorAll('[role="option"]')].at(-1);
    expect(last?.textContent).toBe("Add new person…");
    await act(async () => {
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    const dialog = document.body.querySelector("dialog[open]") as HTMLDialogElement;
    expect((dialog.querySelector('[name="name"]') as HTMLInputElement).value).toBe("Grace Hopper");
    await type(dialog?.querySelector('[name="email"]') ?? null, "grace@example.org");
    await submit(dialog?.querySelector("form") ?? null);
    expect(document.body.querySelector("dialog[open]")).toBeNull();
    expect(host.querySelector(".ui-person-chip")?.textContent).toContain("Grace Hopper");
    expect(field("title").value).toBe("Ship it");
  });
});
