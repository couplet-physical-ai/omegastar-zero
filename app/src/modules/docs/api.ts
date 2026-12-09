import { api } from "../../api/client";
import type { Attachment, Comment, DocContent, Page, PageDraft, PageView, RecentPage, Revision, SearchHit, Space, Template } from "./types";

const root = "/api/v1/docs";
const idPath = (id: string) => encodeURIComponent(id);
const keyPath = (key: string) => encodeURIComponent(key);

export const docsApi = {
  spaces: () => api.get<Space[]>(`${root}/spaces`),
  createSpace: (input: { key: string; name: string; description: string; visibility: Space["visibility"]; members: string[]; groups: string[] }) =>
    api.post<Space>(`${root}/spaces`, { ...input, icon: null }),
  pages: (key: string) => api.get<Page[]>(`${root}/spaces/${keyPath(key)}/pages`),
  page: (id: string) => api.get<PageView>(`${root}/pages/${idPath(id)}`),
  markdown: (id: string) => api.get<PageView>(`${root}/pages/${idPath(id)}`, { format: "markdown" }),
  createPage: (key: string, input: { title: string; parent_id: string | null; content: DocContent }) =>
    api.post<Page>(`${root}/spaces/${keyPath(key)}/pages`, { ...input, format: "json" }),
  updatePage: (id: string, draft: PageDraft, page: Page) =>
    api.put<Page>(`${root}/pages/${idPath(id)}`, {
      title: draft.title,
      parent_id: page.parent_id,
      position: page.position,
      format: "json",
      content: draft.content,
      version: page.version,
    }),
  movePage: (id: string, parent_id: string | null, position: number) =>
    api.post<void>(`${root}/pages/${idPath(id)}/move`, { parent_id, position }),
  trashPage: (id: string) => api.del<void>(`${root}/pages/${idPath(id)}`),
  recent: () => api.get<RecentPage[]>(`${root}/me/recent`),
  favorites: () => api.get<RecentPage[]>(`${root}/me/favorites`),
  favorite: (id: string, enabled: boolean) =>
    enabled ? api.put<void>(`${root}/pages/${idPath(id)}/favorite`) : api.del<void>(`${root}/pages/${idPath(id)}/favorite`),
  search: (q: string) => api.get<SearchHit[]>(`${root}/search`, { q }),
  revisions: (id: string) => api.get<Revision[]>(`${root}/pages/${idPath(id)}/revisions`),
  restoreRevision: (id: string, version: number) => api.post<Page>(`${root}/pages/${idPath(id)}/revisions/${version}/restore`),
  comments: (id: string) => api.get<Comment[]>(`${root}/pages/${idPath(id)}/comments`),
  createComment: (id: string, body: string) => api.post<Comment>(`${root}/pages/${idPath(id)}/comments`, { body, anchor_text: null }),
  resolveComment: (pageId: string, commentId: string, resolved: boolean) =>
    api.put<void>(`${root}/pages/${idPath(pageId)}/comments/${idPath(commentId)}`, { resolved }),
  templates: (key: string) => api.get<Template[]>(`${root}/spaces/${keyPath(key)}/templates`),
  createFromTemplate: (id: string, title: string, parent_id: string | null) =>
    api.post<Page>(`${root}/templates/${idPath(id)}/pages`, { title, parent_id }),
  trash: () => api.get<Page[]>(`${root}/trash`),
  restoreTrash: (id: string) => api.post<void>(`${root}/trash/${idPath(id)}/restore`),
  purgeTrash: (id: string) => api.post<void>(`${root}/trash/${idPath(id)}/purge`),
  upload: (pageId: string, file: File) => {
    const query = new URLSearchParams({ file_name: file.name, content_type: file.type || "application/octet-stream" });
    return api.upload<Attachment>(`${root}/pages/${idPath(pageId)}/attachments?${query.toString()}`, file);
  },
  attachmentUrl: (id: string) => api.url(`${root}/attachments/${idPath(id)}`),
};

export function spacePageUrl(id: string): string {
  return `/docs/pages/${encodeURIComponent(id)}`;
}
