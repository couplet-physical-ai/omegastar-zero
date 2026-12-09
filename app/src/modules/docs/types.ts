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

export interface PageView {
  page: Page;
  format: "json" | "markdown";
  markdown?: string | null;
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

export interface Revision {
  page_id: string;
  version: number;
  title: string;
  content: DocContent;
  author_id: string;
  created_at: string;
}

export interface Comment {
  id: string;
  page_id: string;
  anchor_text: string | null;
  body: string;
  author_id: string;
  resolved: boolean;
  created_at: string;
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
