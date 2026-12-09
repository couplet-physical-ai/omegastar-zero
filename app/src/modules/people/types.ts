export interface Person {
  id: string;
  name: string;
  email: string;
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

export function displayValue(value: string | null | undefined): string {
  return value?.trim() || "Not set";
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  return parts.slice(0, 2).map((part) => part.charAt(0).toUpperCase()).join("");
}
