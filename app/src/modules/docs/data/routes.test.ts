// Every call the Docs client makes, matched against the daemon's routes: `server/src/modules/docs` (operation ids beside
// each line), the people route of `server/src/modules/people`, and nothing this server lacks.

import { describe, expect, it } from "vitest";
import { docsApi } from "./client";
import { transportUpload, uploadForm, type DocsTransport } from "./transport";
import type { Method } from "../host/connect";

const ROUTES = [
  "GET /me docs.me_get",
  "GET /spaces docs.spaces_list",
  "POST /spaces docs.space_create",
  "GET /spaces/{key} docs.space_get",
  "PATCH /spaces/{key} docs.space_update",
  "DELETE /spaces/{key} docs.space_delete",
  "GET /spaces/{key}/tree docs.page_list",
  "GET /spaces/{key}/access docs.space_access_get",
  "PUT /spaces/{key}/access docs.space_access_update",
  "PUT /spaces/{key}/star docs.space_star",
  "DELETE /spaces/{key}/star docs.space_unstar",
  "PUT /spaces/{key}/watch docs.space_watch",
  "DELETE /spaces/{key}/watch docs.space_unwatch",
  "POST /pages docs.page_create",
  "GET /pages/{id} docs.page_get",
  "PATCH /pages/{id} docs.page_update",
  "DELETE /pages/{id} docs.page_trash",
  "POST /pages/{id}/move docs.page_move",
  "POST /pages/{id}/copy docs.page_copy",
  "POST /pages/{id}/restore docs.trash_restore",
  "DELETE /pages/{id}/forever docs.trash_purge",
  "PUT /pages/{id}/content docs.page_content_replace",
  "GET /pages/{id}/children docs.page_children",
  "GET /pages/{id}/descendants docs.page_descendants",
  "GET /pages/{id}/ancestors docs.page_ancestors",
  "GET /pages/{id}/backlinks docs.page_backlinks",
  "GET /pages/{id}/export docs.page_export",
  "GET /pages/{id}/access docs.page_access_get",
  "PUT /pages/{id}/access docs.page_access_update",
  "POST /pages/{id}/access-requests docs.access_request_create",
  "DELETE /pages/{id}/access-requests docs.access_request_withdraw",
  "GET /access-requests docs.access_requests_list",
  "POST /access-requests/{id}/grant docs.access_request_grant",
  "POST /access-requests/{id}/deny docs.access_request_deny",
  "PUT /pages/{id}/star docs.favorite_add",
  "DELETE /pages/{id}/star docs.favorite_remove",
  "PUT /pages/{id}/watch docs.page_watch",
  "DELETE /pages/{id}/watch docs.page_unwatch",
  "GET /pages/{id}/versions docs.revisions_list",
  "POST /pages/{id}/versions docs.revision_create",
  "DELETE /pages/{id}/versions/{n}/label docs.revision_unname",
  "GET /pages/{id}/versions/{n} docs.revision_get",
  "GET /pages/{id}/versions/{n}/diff docs.revision_diff",
  "POST /pages/{id}/versions/{n}/restore docs.revision_restore",
  "GET /pages/{id}/state docs.page_state",
  "GET /pages/{id}/comments docs.comments_list",
  "POST /pages/{id}/comments docs.comment_create",
  "PATCH /comments/{id} docs.comment_update",
  "DELETE /comments/{id} docs.comment_delete",
  "POST /comments/{id}/resolve docs.comment_resolve",
  "POST /comments/{id}/reopen docs.comment_reopen",
  "PUT /reactions docs.reaction_add",
  "DELETE /reactions docs.reaction_remove",
  "GET /labels docs.labels_list",
  "GET /labels/{name}/pages docs.label_pages",
  "PUT /pages/{id}/labels docs.page_labels_set",
  "POST /pages/{id}/labels docs.page_labels_add",
  "DELETE /pages/{id}/labels/{name} docs.page_label_remove",
  "GET /pages/{id}/attachments docs.attachments_list",
  "DELETE /attachments/{id} docs.attachment_delete",
  "GET /recent docs.recent_list",
  "GET /starred docs.favorites_list",
  "GET /trash docs.trash_list",
  "GET /templates docs.templates_list",
  "POST /templates docs.template_create",
  "GET /templates/{id} docs.template_get",
  "PATCH /templates/{id} docs.template_update",
  "DELETE /templates/{id} docs.template_delete",
  "POST /templates/{id}/use docs.template_use",
  "GET /search docs.search",
  "GET /quick docs.quick_find",
  "GET /principals docs.principals_list",
  "GET /resolve docs.resolve",
  "GET /unfurl docs.unfurl",
  "GET __root__/api/v1/people/{id} people.get",
];

const pattern = (path: string) => new RegExp(`^${path.replaceAll(/\{[a-z_]+\}/g, "[^/?]+")}$`);
const served = ROUTES.map((line) => {
  const [method, path, op] = line.split(" ") as [Method, string, string];
  return { method, re: pattern(path), op };
});
const opOf = (method: Method, path: string) => served.find((r) => r.method === method && r.re.test(path.split("?")[0]!))?.op;

/** Arguments for the calls whose first ones are not an id. */
const ARGS: Record<string, unknown[]> = {
  spaces: [{ q: "a" }],
  createSpace: [{ key: "ENG", name: "Engineering" }],
  createPage: [{ space_key: "ENG", title: "A" }],
  accessRequests: ["pending"],
  grantRequest: ["r1", "edit", "page"],
  recent: [{ edited: true }],
  starred: [],
  trash: ["ENG"],
  templates: ["ENG"],
  createTemplate: [{ name: "T" }],
  templateWidens: [{ name: "T", from_page_id: "p1" }],
  search: [{ q: "a", space: "ENG" }],
  quick: ["a"],
  principals: ["a", "person,team"],
  resolve: ["https://docs.example.com/x"],
  labels: ["a"],
  labelPages: ["design"],
  react: ["page", "p1", "+1"],
  unreact: ["page", "p1", "+1"],
  replaceContent: ["p1", { content: {}, base_rev: 1 }],
  setSpaceAccess: ["ENG", [], {}],
  setPageAccess: ["p1", { restricted: true, grants: [] }],
  unfurl: ["https://example.com"],
  me: [],
};

/** Calls that are not a request: an address, the bytes upload (its own route), the generic read. */
const NOT_REQUESTS = new Set(["get", "exportUrl", "upload"]);

function recorder() {
  const sent: { method: Method; path: string }[] = [];
  const t: DocsTransport = {
    kind: "fake",
    request: <T,>(method: Method, path: string) => {
      sent.push({ method, path });
      return Promise.resolve({ items: [] } as T);
    },
    upload: () => Promise.reject(new Error("not here")),
    socket: () => ({ send() {}, close() {} }),
    stream: () => () => {},
  };
  return { sent, api: docsApi(t) };
}

describe("the Docs client against the daemon's routes", () => {
  it("every call lands on a route the server serves, with its method", async () => {
    const { sent, api } = recorder();
    const calls = Object.entries(api).filter(([name]) => !NOT_REQUESTS.has(name)) as [string, (...a: unknown[]) => Promise<unknown>][];
    for (const [name, call] of calls) await call(...(ARGS[name] ?? ["p1", 2, "head"])).catch(() => {});
    for (const [name, call] of calls.filter(([n]) => ["star", "watch", "starSpace", "watchSpace"].includes(n))) await call(ARGS[name]?.[0] ?? "p1", false);
    const unserved = sent.filter((c) => !opOf(c.method, c.path)).map((c) => `${c.method} ${c.path}`);
    expect(unserved).toEqual([]);
    expect(sent.length).toBeGreaterThanOrEqual(calls.length);
  });

  it("asks nothing this server lacks: no notifications, no image signing, no record search", async () => {
    const { sent, api } = recorder();
    expect(Object.keys(api).filter((k) => ["notifications", "markRead", "signImages", "entities", "resolveEntity"].includes(k))).toEqual([]);
    const calls = Object.entries(api).filter(([name]) => !NOT_REQUESTS.has(name)) as [string, (...a: unknown[]) => Promise<unknown>][];
    for (const [name, call] of calls) await call(...(ARGS[name] ?? ["p1", 2, "head"])).catch(() => {});
    const paths = sent.map((c) => c.path);
    expect(paths.filter((p) => /^\/notifications|^\/unfurl\/(sign|batch)|^__root__\/api\/v1\/(search|resolve)/.test(p))).toEqual([]);
  });

  it("the queries carry the names the server reads", async () => {
    const { sent, api } = recorder();
    await api.principals("ada", "person,team");
    await api.descendants("p1", 2);
    await api.diff("p1", 3, "head");
    await api.comments("p1", { kind: "inline", resolved: "all" });
    await api.unreact("comment", "c1", "+1");
    await api.pageState("p1", "AAE=");
    await api.deleteSpace("ENG");
    await api.exportPage("p1", "pdf-html");
    expect(api.exportUrl("p1", "pdf-html", true)).toBe("/api/v1/docs/pages/p1/export?children=true&format=print");
    expect(sent.map((c) => c.path)).toEqual([
      "/principals?kinds=person%2Cteam&q=ada",
      "/pages/p1/descendants?depth=2",
      "/pages/p1/versions/3/diff?against=head",
      "/pages/p1/comments?kind=inline&resolved=all",
      "/reactions?emoji=%2B1&target_id=c1&target_kind=comment",
      "/pages/p1/state?sv=AAE%3D",
      "/spaces/ENG?confirm=ENG",
      "/pages/p1/export?format=print",
    ]);
  });
});

describe("answers in the server's shape", () => {
  it("the tree's rows come as items and are read as nodes", async () => {
    const row = { id: "p1", parent_id: null, position: "a0", title: "Overview", icon: null, child_count: 0, restricted: false };
    const space = { id: "s1", key: "ENG", name: "Engineering", icon: null, home_page_id: "p1", my_level: "admin" as const };
    const t: DocsTransport = {
      kind: "fake",
      request: <T,>() => Promise.resolve({ space, tree_rev: 7, items: [row], next_cursor: null, truncated: false } as T),
      upload: () => Promise.reject(new Error("not here")),
      socket: () => ({ send() {}, close() {} }),
      stream: () => () => {},
    };
    expect(await docsApi(t).tree("ENG")).toEqual({ space, tree_rev: 7, nodes: [row] });
  });
});

describe("uploads: the multipart form docs.attachment_upload reads", () => {
  it("one `file` part with the name and type, the bytes as they are", async () => {
    const seen: { method: string; path: string; headers: Record<string, string>; body?: Uint8Array }[] = [];
    const send = () => async (method: string, path: string, headers: Record<string, string>, body?: Uint8Array) => {
      seen.push({ method, path, headers, body });
      return { status: 201, contentType: "application/json", body: new TextEncoder().encode(JSON.stringify({ id: "a1", filename: "x" })) };
    };
    const bytes = new Uint8Array([0, 1, 2, 255, 13, 10]);
    const got = await transportUpload("/api/v1/docs", send)("p 1", bytes, { name: 'Zoë "plan".png', type: "image/png" });
    expect(got).toEqual({ id: "a1", filename: "x" });
    const [call] = seen;
    expect(call?.method).toBe("POST");
    expect(call?.path).toBe("/api/v1/docs/pages/p%201/attachments");
    const boundary = /^multipart\/form-data; boundary=(.+)$/.exec(call?.headers["Content-Type"] ?? "")?.[1];
    expect(boundary).toBeTruthy();
    const form = new Response(call!.body as BodyInit, { headers: { "Content-Type": call!.headers["Content-Type"]! } });
    const file = (await form.formData()).get("file") as File;
    expect(file.name).toBe('Zoë "plan".png');
    expect(file.type).toBe("image/png");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
  });

  it("a type that is not a media type goes as application/octet-stream, a blank name as file", () => {
    const { body } = uploadForm(new Uint8Array([7]), { name: "", type: "text/html\r\nX-Evil: 1" }, "B");
    const text = new TextDecoder().decode(body);
    expect(text).toBe('--B\r\nContent-Disposition: form-data; name="file"; filename="file"\r\nContent-Type: application/octet-stream\r\n\r\n\u0007\r\n--B--\r\n');
  });
});
