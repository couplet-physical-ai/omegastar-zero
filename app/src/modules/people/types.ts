/** The waiting invite link of a person who has not joined; the link itself is shown only when made. */
export interface InviteStatus {
  id: string;
  state: "open" | "expired";
  email_editable: boolean;
  created_at: string;
  expires_at: string;
}

/** A new invite link, `https://<server>/join/<token>`. */
export interface IssuedInvite {
  id: string;
  url: string;
  email_editable: boolean;
  expires_at: string;
}

export interface PersonEmail {
  email: string;
  primary: boolean;
}

export interface InviteOptions {
  expires_in_days?: number;
  email_editable?: boolean;
}

export interface Person {
  id: string;
  name: string;
  /** The primary email. */
  email: string;
  /** Other emails that also sign in and find the person. */
  secondary_emails?: string[];
  /** Null while the person is invited and has not chosen a password. */
  joined_at?: string | null;
  invite?: InviteStatus | null;
  title?: string | null;
  department_id?: string | null;
  team_ids?: string[];
  manager_id?: string | null;
  phone?: string | null;
  location?: string | null;
  timezone?: string | null;
  pronouns?: string | null;
  bio?: string | null;
  status_text?: string | null;
  status_emoji?: string | null;
  provisioning_status?: string;
  start_date?: string | null;
  created_at?: string;
  updated_at?: string;
  active?: boolean;
  role?: string | null;
  roles?: string[];
}

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

export interface PersonPatch {
  name?: string;
  title?: string | null;
  department_id?: string | null;
  manager_id?: string | null;
  phone?: string | null;
  location?: string | null;
  timezone?: string | null;
  pronouns?: string | null;
  bio?: string | null;
  status_text?: string | null;
  status_emoji?: string | null;
  start_date?: string | null;
}

export interface Team {
  id: string;
  name: string;
  description?: string | null;
  lead_id?: string | null;
  lead_name?: string | null;
}

export interface Department {
  id: string;
  name: string;
  description?: string | null;
  lead_id?: string | null;
  lead_name?: string | null;
}

export interface OrgNode {
  person: Person;
  reports: OrgNode[];
}

/** Where a person is with their account: joined, invited, or their link ran out. */
export type AccessState = "inactive" | "joined" | "invited" | "invite_expired" | "not_joined" | "missing";

export function accessState(person: Pick<Person, "active" | "joined_at" | "invite" | "provisioning_status">): AccessState {
  // The server lists a person whose sign-in account is gone as `missing`.
  if (person.provisioning_status === "missing") return "missing";
  if (person.active === false) return "inactive";
  if (person.joined_at || person.joined_at === undefined) return "joined";
  if (person.invite?.state === "open") return "invited";
  if (person.invite?.state === "expired") return "invite_expired";
  return "not_joined";
}

export function displayValue(value: string | null | undefined): string {
  return value?.trim() || "Not set";
}

export { initials } from "../../ui/feedback";
