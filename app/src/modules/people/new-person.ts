import type { NewPerson } from "./people-api";
import type { Department } from "./types";

export interface AddPersonForm {
  name: string;
  email: string;
  title: string;
  departmentId: string;
  teamId: string;
  managerId: string;
  role: string;
}

export const EMPTY_FORM: AddPersonForm = {
  name: "",
  email: "",
  title: "",
  departmentId: "",
  teamId: "",
  managerId: "",
  role: "member",
};

/** The create request for the Add person form. A blank job title or "No department" is left out, not sent empty. */
export function newPersonPayload(form: AddPersonForm, departments: Department[], password?: string): NewPerson {
  const title = form.title.trim();
  const department = departments.find((item) => item.id === form.departmentId);
  return {
    name: form.name.trim(),
    email: form.email.trim(),
    ...(title ? { title } : {}),
    ...(department ? { department: department.name } : {}),
    roles: [form.role],
    team_ids: form.teamId ? [form.teamId] : [],
    manager_id: form.managerId || null,
    ...(password ? { password } : {}),
  };
}
