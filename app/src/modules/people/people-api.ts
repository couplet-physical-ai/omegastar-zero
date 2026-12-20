import { api, withQuery } from "../../api/client";
import { queryForDirectory, type DirectoryFilters } from "./directory-state";
import type { Department, InviteOptions, IssuedInvite, OrgNode, Page, Person, PersonEmail, PersonPatch, Team } from "./types";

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
  /** Without a password the person is invited, and the answer carries the link. */
  invite?: InviteOptions;
}

/** A created person, with the invite link when they were added without a password. */
export type CreatedPerson = Person & { invite_link?: IssuedInvite | null };

function inviteQuery(options: InviteOptions): Record<string, string> {
  const query: Record<string, string> = {};
  if (options.expires_in_days !== undefined) query.expires_in_days = String(options.expires_in_days);
  if (options.email_editable !== undefined) query.email_editable = String(options.email_editable);
  return query;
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
  create(input: NewPerson): Promise<CreatedPerson> {
    return api.post<CreatedPerson>(ROOT, input);
  },
  /** A new invite link for someone who has not joined; earlier links stop working. */
  invite(id: string, options: InviteOptions = {}): Promise<IssuedInvite> {
    return api.post<IssuedInvite>(withQuery(`${personPath(id)}/invite`, inviteQuery(options)));
  },
  revokeInvite(id: string): Promise<void> {
    return api.del<void>(`${personPath(id)}/invite`);
  },
  async emails(id: string): Promise<PersonEmail[]> {
    return (await api.get<Page<PersonEmail>>(`${personPath(id)}/emails`)).items;
  },
  async addEmail(id: string, email: string): Promise<PersonEmail[]> {
    return (await api.post<Page<PersonEmail>>(`${personPath(id)}/emails`, { email })).items;
  },
  async removeEmail(id: string, email: string): Promise<PersonEmail[]> {
    return (await api.del<Page<PersonEmail>>(`${personPath(id)}/emails/${encodeURIComponent(email)}`)).items;
  },
  async makePrimary(id: string, email: string): Promise<PersonEmail[]> {
    return (await api.post<Page<PersonEmail>>(`${personPath(id)}/emails/${encodeURIComponent(email)}/primary`)).items;
  },
  update(id: string, patch: PersonPatch): Promise<Person> {
    return api.patch<Person>(personPath(id), patch);
  },
  /** Deletes the person for good: `DELETE /api/v1/people/{id}`. */
  remove(id: string): Promise<void> {
    return api.del<void>(personPath(id));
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
  /**
   * Whether the person has a photo of their own.
   * Without one the photo URL answers generated initials, an SVG.
   * An upload is only ever PNG, JPEG or WebP.
   */
  async hasPhoto(id: string, version = 0): Promise<boolean> {
    const body = await api.get<unknown>(`${personPath(id)}/photo`, version ? { v: version } : undefined);
    return typeof body === "string" && body !== "" && !body.startsWith("<svg");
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
