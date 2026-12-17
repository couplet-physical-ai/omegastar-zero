import { api } from "../../api/client";
import { queryForDirectory, type DirectoryFilters } from "./directory-state";
import type { Department, OrgNode, Page, Person, PersonPatch, Team } from "./types";

const ROOT = "/api/v1/people";

function personPath(id: string): string {
  return `${ROOT}/${encodeURIComponent(id)}`;
}

function groupPath(kind: "teams" | "departments", id?: string): string {
  return id ? `${ROOT}/${kind}/${encodeURIComponent(id)}` : `${ROOT}/${kind}`;
}

export interface NewPerson {
  name: string;
  email: string;
  /** Left out when blank. */
  title?: string;
  /** A department by name; left out for No department. */
  department?: string;
  /** A department by id; the server prefers it over `department`. */
  department_id?: string;
  roles: string[];
  team_ids: string[];
  manager_id: string | null;
  password?: string;
}

export interface GroupWrite {
  name: string;
  description: string;
  lead_id: string | null;
}

export interface GroupMetadataUpdate {
  description: string;
  lead_id: string | null;
}

export const peopleApi = {
  list(filters: DirectoryFilters, cursor?: string | null): Promise<Page<Person>> {
    return api.get<Page<Person>>(ROOT, queryForDirectory(filters, cursor));
  },
  get(id: string): Promise<Person> {
    return api.get<Person>(personPath(id));
  },
  async reports(id: string): Promise<Person[]> {
    return (await api.get<Page<Person>>(`${personPath(id)}/reports`)).items;
  },
  currentPersonId(): Promise<{ id: string; roles?: string[] }> {
    return api.get<{ id: string; roles?: string[] }>("/api/me");
  },
  create(input: NewPerson): Promise<Person> {
    return api.post<Person>(ROOT, input);
  },
  update(id: string, patch: PersonPatch): Promise<Person> {
    return api.patch<Person>(personPath(id), patch);
  },
  deactivate(id: string): Promise<void> {
    return api.post<void>(`${personPath(id)}/deactivate`);
  },
  uploadPhoto(id: string, image: Blob): Promise<unknown> {
    return api.upload<unknown>(`${personPath(id)}/photo`, image, "file");
  },
  deletePhoto(id: string): Promise<void> {
    return api.del<void>(`${personPath(id)}/photo`);
  },
  photoUrl(id: string): string {
    return api.url(`${personPath(id)}/photo`);
  },
  async orgChart(): Promise<OrgNode[]> {
    return (await api.get<Page<OrgNode>>(`${ROOT}/org-chart`)).items;
  },
  async listTeams(): Promise<Team[]> {
    return (await api.get<Page<Team>>(groupPath("teams"))).items;
  },
  async listDepartments(): Promise<Department[]> {
    return (await api.get<Page<Department>>(groupPath("departments"))).items;
  },
  createGroup(kind: "teams" | "departments", input: GroupWrite): Promise<Team | Department> {
    return api.post<Team | Department>(groupPath(kind), input);
  },
  updateGroup(kind: "teams" | "departments", id: string, input: GroupMetadataUpdate): Promise<Team | Department> {
    return api.patch<Team | Department>(groupPath(kind, id), input);
  },
  deleteGroup(kind: "teams" | "departments", id: string): Promise<void> {
    return api.del<void>(groupPath(kind, id));
  },
  async members(kind: "teams" | "departments", id: string): Promise<Person[]> {
    if (kind === "teams") {
      const result = await api.get<Page<Person>>(`${groupPath(kind, id)}/members`);
      return result.items;
    }
    const filters = { search: "", team: "", department: id, manager: "" };
    const firstPage = await peopleApi.list(filters);
    const members = [...firstPage.items];
    const seen = new Set<string>();
    let cursor = firstPage.next_cursor;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const page = await peopleApi.list(filters, cursor);
      members.push(...page.items);
      cursor = page.next_cursor;
    }
    return members;
  },
  async addMember(kind: "teams" | "departments", id: string, personId: string): Promise<void> {
    if (kind === "teams") {
      await api.put<void>(`${groupPath(kind, id)}/members/${encodeURIComponent(personId)}`);
      return;
    }
    await this.update(personId, { department_id: id });
  },
  async removeMember(kind: "teams" | "departments", id: string, personId: string): Promise<void> {
    if (kind === "teams") {
      await api.del<void>(`${groupPath(kind, id)}/members/${encodeURIComponent(personId)}`);
      return;
    }
    await this.update(personId, { department_id: null });
  },
};
