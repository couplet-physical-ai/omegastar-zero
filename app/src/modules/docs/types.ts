import type { JSONContent } from "@tiptap/core";

export type DocContent = JSONContent;

export interface Space {
  id: string;
  key: string;
  name: string;
  description: string;
  icon: string | null;
  visibility: "everyone" | "members";
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface Page {
  id: string;
  space_id: string;
  parent_id: string | null;
  position: number;
  title: string;
  content: DocContent;
  plain_text: string;
  created_by: string;
  updated_by: string;
  updated_at: string;
  version: number;
  deleted_at: string | null;
}

/** A person from People; the photo is at `/api/v1/people/{id}/photo`. */
export interface PersonRef {
  id: string;
  email: string;
  name: string;
}

export interface PageView {
  page: Page;
  format: "json" | "markdown";
  markdown?: string | null;
  last_editor?: PersonRef | null;
}

export interface RecentPage {
  id: string;
  space_key: string;
  title: string;
  viewed_at: string;
}

export interface SearchHit {
  id: string;
  space_key: string;
  parent_id: string | null;
  title: string;
  excerpt: string;
  rank: number;
  version: number;
  updated_at: string;
}

export interface SearchPage {
  items: SearchHit[];
  next_cursor: string | null;
}

export interface Revision {
  page_id: string;
  version: number;
  title: string;
  content: DocContent;
  author_id: string;
  created_at: string;
  current: boolean;
  author?: PersonRef | null;
}

export interface Comment {
  id: string;
  page_id: string;
  anchor_text: string | null;
  body: string;
  author_id: string;
  resolved: boolean;
  created_at: string;
  author?: PersonRef | null;
}

export interface Template {
  id: string;
  space_id: string;
  title: string;
  description: string;
  content: DocContent;
  created_by: string;
  created_at: string;
}

export type AccessLevel = "read" | "write";

export interface SpaceMember {
  person_id: string;
  level: AccessLevel;
  person?: PersonRef | null;
}

export interface SpaceGroup {
  key: string;
  level: AccessLevel;
}

/** Who may open a space; in a members-only space each member or group reads or also writes. */
export interface SpaceAccess {
  visibility: Space["visibility"];
  members: SpaceMember[];
  groups: SpaceGroup[];
}

export interface Attachment {
  id: string;
  page_id: string;
  file_name: string;
  content_type: string;
  size: number;
  uploaded_by: string;
  created_at: string;
}

export interface PageDraft {
  title: string;
  content: DocContent;
}

export const EMPTY_DOC: DocContent = {
  type: "doc",
  content: [{ type: "paragraph" }],
};
