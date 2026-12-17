// "Add new …" for People's lists: a department, a team or a person, each created in its own small form and then
// picked in the list that asked. Other modules pass these to `SelectField`, `Select` or `PickerField` as `create`.
import { photoPath, type PersonRef } from "../../ui/peopleSearch";
import { type CreateFormProps, type Creator, FormDialog, formKey, type SelectOption, TextAreaField, TextField, useForm } from "../../ui";
import { peopleApi } from "./people-api";
import { groupName, MAX_EMAIL, MAX_NAME, MAX_TITLE, personServerCodes } from "./rules";

type GroupKind = "departments" | "teams";

function NewGroup({ kind, initialText, onCreated, onClose }: CreateFormProps<SelectOption> & { kind: GroupKind }) {
  const noun = kind === "departments" ? "department" : "team";
  const form = useForm({
    formKey: formKey("people", noun, "new"),
    initial: { name: initialText, description: "" },
    rules: { name: groupName },
    onSubmit: (values: { name: string; description: string }) =>
      peopleApi.createGroup(kind, { name: values.name.trim(), description: values.description.trim(), lead_id: null }),
    onSuccess: (group) => onCreated({ value: group.id, label: group.name }),
    serverCodes: { invalid_group_name: "name", already_exists: "name" },
  });
  return (
    <FormDialog form={form} title={`New ${noun}`} submit={`Create ${noun}`} onClose={onClose}>
      <TextField name="name" label="Name" autoFocus />
      <TextAreaField name="description" label="Description" rows={2} />
    </FormDialog>
  );
}

function NewDepartment(props: CreateFormProps<SelectOption>) {
  return <NewGroup kind="departments" {...props} />;
}

function NewTeam(props: CreateFormProps<SelectOption>) {
  return <NewGroup kind="teams" {...props} />;
}

interface NewPersonValues {
  name: string;
  email: string;
  title: string;
}

function NewPerson({ initialText, onCreated, onClose }: CreateFormProps<PersonRef>) {
  const typedEmail = initialText.includes("@");
  const form = useForm({
    formKey: formKey("people", "person", "new"),
    initial: { name: typedEmail ? "" : initialText, email: typedEmail ? initialText : "", title: "" },
    rules: { name: { required: true, maxLength: MAX_NAME }, email: { required: true, maxLength: MAX_EMAIL, format: "email" }, title: { maxLength: MAX_TITLE } },
    onSubmit: async (values: NewPersonValues): Promise<PersonRef> => {
      const title = values.title.trim();
      const person = await peopleApi.create({ name: values.name.trim(), email: values.email.trim(), ...(title ? { title } : {}), roles: ["member"], team_ids: [], manager_id: null });
      return { id: person.id, name: person.name, email: person.email, title: person.title ?? null, photo_url: photoPath(person.id) };
    },
    onSuccess: (person) => onCreated(person),
    serverCodes: personServerCodes,
  });
  return (
    <FormDialog form={form} title="New person" submit="Add person" onClose={onClose}>
      <TextField name="name" label="Name" autoComplete="off" autoFocus />
      <TextField name="email" label="Email" type="email" autoComplete="off" />
      <TextField name="title" label="Job title" />
    </FormDialog>
  );
}

export const departmentCreator: Creator<SelectOption> = { noun: "department", permission: "people:write", Form: NewDepartment };
export const teamCreator: Creator<SelectOption> = { noun: "team", permission: "people:write", Form: NewTeam };
export const personCreator: Creator<PersonRef> = { noun: "person", permission: "people:write", Form: NewPerson };
