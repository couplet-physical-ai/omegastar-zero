import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { Actor, type AppState, type Authenticator } from "../../core/index.ts";
import { moduleApp, TempDb, testState } from "../../core/testing.ts";
import { spec as notifySpec } from "../notify/index.ts";
import { spec as peopleSpec } from "../people/index.ts";
import { asPerson } from "./backend.ts";
import { setConnector } from "./context.ts";
import { FakeEngine } from "./fake-engine.ts";
import { handOver } from "./handover.ts";
import { errors } from "./model.ts";
import { QUOTA_CHECK_MS, quotaWatch } from "./notices.ts";
import { spec } from "./index.ts";
import { isText } from "./api.ts";

const ADA = "01a2911e-2000-7000-8000-00000000000a";
const BEN = "01a2911e-2000-7000-8000-00000000000b";
const CLEO = "01a2911e-2000-7000-8000-00000000000c";
const DEE = "01a2911e-2000-7000-8000-00000000000d";
const FAY = "01a2911e-2000-7000-8000-00000000000f";
const GUS = "01a2911e-2000-7000-8000-000000000010";
const MEMBER = ["drive:read", "drive:write", "drive:share_public", "notify:read"];
const PEOPLE: Record<string, { name: string; roles: string[] }> = {
  [ADA]: { name: "Ada Example", roles: [...MEMBER, "drive:admin"] },
  [BEN]: { name: "Ben Example", roles: MEMBER },
  [CLEO]: { name: "Cleo Example", roles: ["drive:read"] },
  [DEE]: { name: "Dee Example", roles: MEMBER },
  [FAY]: { name: "Fay Example", roles: MEMBER },
  [GUS]: { name: "Gus Example", roles: MEMBER },
};

const byHeader: Authenticator = (_state, headers) => {
  const who = headers.get("x-as");
  const person = who === null ? undefined : PEOPLE[who];
  if (who === null || person === undefined) return Promise.resolve(Actor.anonymous());
  return Promise.resolve(Actor.user({ id: who, email: `${person.name.split(" ")[0]?.toLowerCase()}@example.com`, roles: person.roles }));
};

const skip = process.env["OMZ_TEST_DATABASE_URL"] === undefined;
let temp: TempDb | null;
let state: AppState;
let engine: FakeEngine;
let app: ReturnType<typeof moduleApp>;

async function ask(as: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any; res: Response }> {
  const init: RequestInit & { headers: Record<string, string> } = { method, headers: { ...headers } };
  if (as !== null) init.headers["x-as"] = as;
  if (body instanceof FormData || body instanceof Uint8Array) init.body = body as RequestInit["body"];
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers["content-type"] = "application/json";
  }
  const res = await app.request(`/api/v1/drive${path}`, init);
  const text = await res.clone().text();
  let json: any = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json, res };
}

function form(fields: Record<string, string | Blob>): FormData {
  const out = new FormData();
  for (const [key, value] of Object.entries(fields)) out.append(key, value);
  return out;
}

const enc = encodeURIComponent;

describe.skipIf(skip)("drive with a fake engine", () => {
  beforeAll(async () => {
    temp = await TempDb.create();
    if (temp === null) throw new Error("OMZ_TEST_DATABASE_URL is not set");
    state = testState([peopleSpec(), notifySpec(), spec()], { authenticator: byHeader });
    await state.attachDb(await temp.connect());
    for (const [id, person] of Object.entries(PEOPLE)) {
      await state.db().sql.unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)", [id, `${person.name.split(" ")[0]?.toLowerCase()}@example.com`, person.name]);
    }
    engine = new FakeEngine();
    for (const [id, person] of Object.entries(PEOPLE)) engine.names.set(id, { name: person.name, email: null });
    setConnector(() => Promise.resolve(engine));
    app = moduleApp(state, [spec()]);
  });

  afterAll(async () => {
    setConnector(null);
    await state?.db().close();
    await temp?.drop();
    temp = null;
  });

  test("anonymous callers and missing permissions are refused", async () => {
    expect((await ask(null, "GET", "/drives")).status).toBe(401);
    expect((await ask(CLEO, "POST", "/folders", { name: "No" })).status).toBe(403);
    expect((await ask(BEN, "GET", "/admin/status")).status).toBe(403);
  });

  test("files and folders: create, list, rename, move, copy, trash, restore", async () => {
    const drives = await ask(ADA, "GET", "/drives");
    expect(drives.status).toBe(200);
    expect(drives.json.items[0].kind).toBe("personal");
    const folder = await ask(ADA, "POST", "/folders", { name: "Reports" });
    expect(folder.status).toBe(201);
    expect((await ask(ADA, "POST", "/folders", { name: "Reports" })).json.error.code).toBe("already_exists");
    expect((await ask(ADA, "POST", "/folders", { name: "a/b" })).status).toBe(400);
    const up = await ask(ADA, "POST", "/files", form({ file: new Blob(["quarterly numbers"]), name: "q1.txt", parent_id: folder.json.id }));
    expect(up.status).toBe(201);
    const file = up.json;
    const list = await ask(ADA, "GET", `/items?parent_id=${enc(folder.json.id)}`);
    expect(list.json.items.map((i: any) => i.name)).toEqual(["q1.txt"]);
    expect(list.json.crumbs.at(-1).name).toBe("Reports");
    const text = await ask(ADA, "GET", `/items/${enc(file.id)}/text`);
    expect(text.json.text).toBe("quarterly numbers");
    const range = await ask(ADA, "GET", `/items/${enc(file.id)}/content`, undefined, { range: "bytes=0-8" });
    expect([range.status, await range.res.text()]).toEqual([206, "quarterly"]);
    const renamed = await ask(ADA, "PATCH", `/items/${enc(file.id)}`, { name: "q1-final.txt" });
    expect(renamed.json.name).toBe("q1-final.txt");
    const sub = await ask(ADA, "POST", "/folders", { name: "Archive", parent_id: folder.json.id });
    const moved = await ask(ADA, "PATCH", `/items/${enc(file.id)}`, { parent_id: sub.json.id });
    expect(moved.json.parent_id).toBe(sub.json.id);
    const copy = await ask(ADA, "POST", `/items/${enc(file.id)}/copy`, { parent_id: folder.json.id });
    expect([copy.status, copy.json.name]).toEqual([201, "q1-final.txt"]);
    expect((await ask(ADA, "DELETE", `/items/${enc(copy.json.id)}`)).status).toBe(204);
    const trash = await ask(ADA, "GET", "/drives/personal/trash");
    const entry = trash.json.items.find((e: any) => e.name === "q1-final.txt");
    expect(entry).toBeDefined();
    const restored = await ask(ADA, "POST", `/drives/personal/trash/${enc(entry.id)}/restore`);
    expect([restored.status, restored.json.name]).toEqual([200, "q1-final.txt"]);
  });

  test("versions: replacing content keeps the old one, restoring brings it back", async () => {
    const up = await ask(ADA, "POST", "/files", form({ file: new Blob(["v1"]), name: "notes.md" }));
    const replaced = await ask(ADA, "PUT", `/items/${enc(up.json.id)}/content`, form({ file: new Blob(["v2 longer"]) }));
    expect(replaced.json.size).toBe(9);
    const versions = await ask(ADA, "GET", `/items/${enc(up.json.id)}/versions`);
    expect(versions.json.items.length).toBe(1);
    await ask(ADA, "POST", `/items/${enc(up.json.id)}/versions/${enc(versions.json.items[0].id)}/restore`);
    expect((await ask(ADA, "GET", `/items/${enc(up.json.id)}/text`)).json.text).toBe("v1");
  });

  test("versions: a viewer and an editor read them (list and content), the editor and the owner restore; a share without them says so", async () => {
    const up = await ask(ADA, "POST", "/files", form({ file: new Blob(["first"]), name: "history.txt" }));
    const id = enc(up.json.id as string);
    expect((await ask(ADA, "PUT", `/items/${id}/content`, form({ file: new Blob(["second"]) }))).status).toBe(200);
    const viewer = await ask(ADA, "POST", `/items/${id}/shares`, { person_id: FAY, role: "viewer" });
    const editor = await ask(ADA, "POST", `/items/${id}/shares`, { person_id: GUS, role: "editor" });
    expect([viewer.status, editor.status]).toEqual([201, 201]);
    const textNow = async (): Promise<string> => (await ask(ADA, "GET", `/items/${id}/text`)).json.text as string;
    const firstVersion = async (as: string): Promise<string> => (await ask(as, "GET", `/items/${id}/versions`)).json.items[0].id as string;
    // Reading the versions needs read access: the owner, the viewer and the editor list and download them.
    for (const who of [ADA, FAY, GUS]) {
      const list = await ask(who, "GET", `/items/${id}/versions`);
      expect([list.status, list.json.items.length]).toEqual([200, 1]);
      const content = await ask(who, "GET", `/items/${id}/versions/${enc(list.json.items[0].id)}/content`);
      expect([content.status, await content.res.text()]).toEqual([200, "first"]);
    }
    // Restoring one changes the file: the viewer may not; the editor and the owner may.
    const byViewer = await ask(FAY, "POST", `/items/${id}/versions/${enc(await firstVersion(ADA))}/restore`);
    expect([byViewer.status, byViewer.json.error.code]).toEqual([403, "drive_denied"]);
    expect(await textNow()).toBe("second");
    const byEditor = await ask(GUS, "POST", `/items/${id}/versions/${enc(await firstVersion(GUS))}/restore`);
    expect(byEditor.status).toBe(200);
    expect(await textNow()).toBe("first");
    const byOwner = await ask(ADA, "POST", `/items/${id}/versions/${enc(await firstVersion(ADA))}/restore`);
    expect(byOwner.status).toBe(200);
    expect(await textNow()).toBe("second");
    // A share made with the engine's plain roles (no versions): the file reads, its versions are refused,
    // and changing the share's role gives them.
    const version = await firstVersion(ADA);
    engine.withoutHistory(viewer.json.id as string);
    expect((await ask(FAY, "GET", `/items/${id}`)).status).toBe(200);
    const plain = await ask(FAY, "GET", `/items/${id}/versions`);
    expect([plain.status, plain.json.error.code]).toEqual([403, "drive_denied"]);
    expect((await ask(FAY, "GET", `/items/${id}/versions/${enc(version)}/content`)).status).toBe(403);
    expect((await ask(ADA, "PATCH", `/items/${id}/shares/${enc(viewer.json.id)}`, { role: "viewer" })).status).toBe(200);
    expect((await ask(FAY, "GET", `/items/${id}/versions`)).status).toBe(200);
    // Someone the file is not shared with sees neither the file nor its versions.
    expect((await ask(CLEO, "GET", `/items/${id}/versions`)).status).toBe(404);
  });

  test("a save with If-Match writes only over the version it read; a stale one is refused with both kept", async () => {
    const up = await ask(ADA, "POST", "/files", form({ file: new Blob(["draft one"]), name: "minutes.txt" }));
    const read = up.json.etag as string;
    const first = await ask(ADA, "PUT", `/items/${enc(up.json.id)}/content`, form({ file: new Blob(["draft two"]) }), { "if-match": read });
    expect(first.status).toBe(200);
    expect(first.json.etag).not.toBe(read);
    // A second editor still holding the first etag: refused, nothing written.
    const stale = await ask(ADA, "PUT", `/items/${enc(up.json.id)}/content`, form({ file: new Blob(["other edit"]) }), { "if-match": read });
    expect(stale.status).toBe(412);
    expect(stale.json.error.code).toBe("drive_changed");
    expect((await ask(ADA, "GET", `/items/${enc(up.json.id)}/text`)).json.text).toBe("draft two");
    expect((await ask(ADA, "GET", `/items/${enc(up.json.id)}/versions`)).json.items.length).toBe(1);
    // The form field does the same for agents, quoted or not.
    const bare = String(first.json.etag).replaceAll('"', "");
    const byField = await ask(ADA, "PUT", `/items/${enc(up.json.id)}/content`, form({ file: new Blob(["draft three"]), if_match: bare }));
    expect(byField.status).toBe(200);
    const staleField = await ask(ADA, "PUT", `/items/${enc(up.json.id)}/content`, form({ file: new Blob(["x"]), if_match: bare }));
    expect(staleField.json.error.code).toBe("drive_changed");
    // Without If-Match the save goes through as before.
    expect((await ask(ADA, "PUT", `/items/${enc(up.json.id)}/content`, form({ file: new Blob(["draft four"]) }))).status).toBe(200);
    // Someone who may only read cannot save at all.
    expect((await ask(BEN, "PUT", `/items/${enc(up.json.id)}/content`, form({ file: new Blob(["mine"]) }))).status).toBe(404);
  });

  test("sharing with a person tells them and lets them read", async () => {
    const folder = await ask(ADA, "POST", "/folders", { name: "Shared plans" });
    await ask(ADA, "POST", "/files", form({ file: new Blob(["plan"]), name: "plan.txt", parent_id: folder.json.id }));
    expect((await ask(BEN, "GET", `/items?parent_id=${enc(folder.json.id)}`)).status).toBe(404);
    const share = await ask(ADA, "POST", `/items/${enc(folder.json.id)}/shares`, { person_id: BEN, role: "viewer" });
    expect([share.status, share.json.target.id, share.json.role]).toEqual([201, BEN, "viewer"]);
    const shared = await ask(BEN, "GET", "/shared");
    expect(shared.json.items.map((s: any) => s.item.name)).toContain("Shared plans");
    expect((await ask(BEN, "GET", `/items?parent_id=${enc(folder.json.id)}`)).json.items.length).toBe(1);
    const told = await state.db().sql.unsafe<{ n: string }[]>("SELECT count(*)::text AS n FROM omz.notify_inbox WHERE person_id = $1", [BEN]);
    expect(Number(told[0]?.n)).toBeGreaterThan(0);
    expect((await ask(BEN, "POST", "/folders", { name: "nope", parent_id: folder.json.id })).status).toBe(403);
    await ask(ADA, "PATCH", `/items/${enc(folder.json.id)}/shares/${enc(share.json.id)}`, { role: "editor" });
    expect((await ask(BEN, "POST", "/folders", { name: "from ben", parent_id: folder.json.id })).status).toBe(201);
    expect((await ask(ADA, "DELETE", `/items/${enc(folder.json.id)}/shares/${enc(share.json.id)}`)).status).toBe(204);
    expect((await ask(BEN, "GET", `/items?parent_id=${enc(folder.json.id)}`)).status).toBe(404);
  });

  test("public links: password, listing, download, upload-only", async () => {
    const folder = await ask(ADA, "POST", "/folders", { name: "Press kit" });
    await ask(ADA, "POST", "/files", form({ file: new Blob(["logo bytes"]), name: "logo.txt", parent_id: folder.json.id }));
    const link = await ask(ADA, "POST", `/items/${enc(folder.json.id)}/links`, { role: "view", password: "correct horse" });
    expect(link.status).toBe(201);
    expect(link.json.url).toContain("/drive/s/");
    const token = link.json.url.split("/drive/s/")[1];
    expect((await ask(null, "GET", `/public/${token}`)).json.error.code).toBe("drive_password_required");
    const listed = await ask(null, "GET", `/public/${token}`, undefined, { "x-drive-password": "correct horse" });
    expect(listed.json.items.map((i: any) => i.name)).toEqual(["logo.txt"]);
    expect(listed.json.name).toBe("Press kit");
    expect(listed.json.root).toBeUndefined();
    // A link to one file: its name, and the link's own address downloads it.
    const logo = listed.json.items[0];
    const logoId = (await ask(ADA, "GET", `/items?parent_id=${enc(folder.json.id)}`)).json.items.find((i: any) => i.name === logo.name).id;
    const one = await ask(ADA, "POST", `/items/${enc(logoId)}/links`, { role: "view" });
    const oneToken = one.json.url.split("/drive/s/")[1];
    const single = await ask(null, "GET", `/public/${oneToken}`);
    expect([single.json.kind, single.json.name, single.json.items.length]).toEqual(["file", "logo.txt", 1]);
    expect(await (await ask(null, "GET", `/public/${oneToken}/content`)).res.text()).toBe("logo bytes");
    const bytes = await ask(null, "GET", `/public/${token}/content?path=${enc("/logo.txt")}`, undefined, { "x-drive-password": "correct horse" });
    expect(await bytes.res.text()).toBe("logo bytes");
    expect((await ask(CLEO, "POST", `/items/${enc(folder.json.id)}/links`, { role: "view" })).status).toBe(403);
    const drop = await ask(ADA, "POST", `/items/${enc(folder.json.id)}/links`, { role: "upload" });
    const dropToken = drop.json.url.split("/drive/s/")[1];
    const dropped = await ask(null, "POST", `/public/${dropToken}/files`, form({ file: new Blob(["hi"]), name: "from-outside.txt" }));
    expect(dropped.status).toBe(201);
    expect((await ask(null, "GET", `/public/${dropToken}`)).json.items).toEqual([]);
    expect((await ask(ADA, "DELETE", `/items/${enc(folder.json.id)}/links/${enc(link.json.id)}`)).status).toBe(204);
    expect((await ask(null, "GET", `/public/${token}`)).json.error.code).toBe("drive_link_expired");
  });

  test("resumable uploads: multipart chunks and tus PATCH", async () => {
    const data = new TextEncoder().encode("0123456789abcdef");
    const made = await ask(ADA, "POST", "/uploads", { name: "big.bin", size: data.length });
    expect([made.status, made.json.offset, made.json.done]).toEqual([201, 0, false]);
    const first = await ask(ADA, "PATCH", `/uploads/${made.json.id}`, form({ offset: "0", chunk: new Blob([data.slice(0, 6)]) }));
    expect(first.json.offset).toBe(6);
    expect((await ask(ADA, "PATCH", `/uploads/${made.json.id}`, form({ offset: "0", chunk: new Blob([data.slice(0, 6)]) }))).json.error.code).toBe("drive_upload_offset");
    const head = await ask(ADA, "GET", `/uploads/${made.json.id}`);
    expect(head.res.headers.get("upload-offset")).toBe("6");
    const tus = await ask(ADA, "PATCH", `/uploads/${made.json.id}`, data.slice(6), {
      "content-type": "application/offset+octet-stream",
      "upload-offset": "6",
      "content-length": String(data.length - 6),
      "tus-resumable": "1.0.0",
    });
    expect([tus.status, tus.res.headers.get("upload-offset")]).toEqual([204, "16"]);
    const itemId = tus.res.headers.get("x-drive-item-id");
    expect(itemId).not.toBeNull();
    expect((await ask(ADA, "GET", `/items/${enc(itemId ?? "")}`)).json.size).toBe(16);
    expect((await ask(BEN, "GET", `/uploads/${made.json.id}`)).status).toBe(404);
  });

  test("download links work without signing in and expire", async () => {
    const up = await ask(ADA, "POST", "/files", form({ file: new Blob(["linked"]), name: "linked.txt" }));
    const link = await ask(ADA, "POST", `/items/${enc(up.json.id)}/link`);
    expect(link.status).toBe(201);
    const path = new URL(link.json.url).pathname.replace("/api/v1/drive", "");
    const got = await ask(null, "GET", path);
    expect([got.status, await got.res.text()]).toEqual([200, "linked"]);
    expect(got.res.headers.get("content-disposition")).toContain("linked.txt");
    await state.db().sql.unsafe("UPDATE omz.drive_links SET expires_at = now() - interval '1 second'");
    expect((await ask(null, "GET", path)).json.error.code).toBe("drive_link_expired");
  });

  test("comments with mentions tell readers only", async () => {
    const up = await ask(ADA, "POST", "/files", form({ file: new Blob(["draft"]), name: "draft.txt" }));
    await ask(ADA, "POST", `/items/${enc(up.json.id)}/shares`, { person_id: BEN, role: "viewer" });
    const before = await state.db().sql.unsafe<{ n: string }[]>("SELECT count(*)::text AS n FROM omz.notify_inbox WHERE person_id = ANY($1::uuid[])", [[BEN, DEE]]);
    const made = await ask(ADA, "POST", `/items/${enc(up.json.id)}/comments`, { body: `Look @[Ben Example](person:${BEN}) and @[Dee Example](person:${DEE})` });
    expect(made.status).toBe(201);
    const after = await state.db().sql.unsafe<{ person_id: string }[]>("SELECT person_id::text AS person_id FROM omz.notify_inbox WHERE person_id = ANY($1::uuid[])", [[BEN, DEE]]);
    expect(after.length - Number(before[0]?.n)).toBe(1);
    expect(after.some((row) => row.person_id === DEE)).toBe(false);
    expect((await ask(BEN, "GET", `/items/${enc(up.json.id)}/comments`)).json.items.length).toBe(1);
    expect((await ask(BEN, "PATCH", `/items/${enc(up.json.id)}/comments/${made.json.id}`, { body: "mine now" })).status).toBe(403);
    expect((await ask(ADA, "PATCH", `/items/${enc(up.json.id)}/comments/${made.json.id}`, { body: "edited" })).json.edited_at).not.toBeNull();
    expect((await ask(ADA, "DELETE", `/items/${enc(up.json.id)}/comments/${made.json.id}`)).status).toBe(204);
    expect((await ask(ADA, "POST", `/items/${enc(up.json.id)}/comments`, { body: "   " })).status).toBe(400);
  });

  test("shared drives: create, members, last manager, delete", async () => {
    const made = await ask(BEN, "POST", "/drives", { name: "Project Falcon" });
    expect([made.status, made.json.kind, made.json.role]).toEqual([201, "shared", "manager"]);
    expect((await ask(BEN, "POST", "/drives", { name: "Big", quota: 1000 })).status).toBe(403);
    const member = await ask(BEN, "POST", `/drives/${enc(made.json.id)}/members`, { person_id: DEE, role: "editor" });
    expect(member.status).toBe(201);
    const members = await ask(BEN, "GET", `/drives/${enc(made.json.id)}/members`);
    const own = members.json.items.find((m: any) => m.target.id === BEN);
    expect((await ask(BEN, "DELETE", `/drives/${enc(made.json.id)}/members/${enc(own.id)}`)).json.error.code).toBe("drive_last_manager");
    expect((await ask(DEE, "GET", "/drives")).json.items.map((d: any) => d.name)).toContain("Project Falcon");
    const quota = await ask(ADA, "PATCH", `/drives/${enc(made.json.id)}`, { quota: 5000 });
    expect(quota.json?.quota?.total, JSON.stringify(quota.json)).toBe(5000);
    expect((await ask(BEN, "DELETE", `/drives/${enc(made.json.id)}`)).status).toBe(204);
    expect((await ask(DEE, "GET", "/drives")).json.items.map((d: any) => d.name)).not.toContain("Project Falcon");
  });

  test("search finds by name and content", async () => {
    await ask(ADA, "POST", "/files", form({ file: new Blob(["the marsupial census"]), name: "census.txt" }));
    expect((await ask(ADA, "GET", "/search?q=census")).json.items.map((h: any) => h.item.name)).toContain("census.txt");
    expect((await ask(ADA, "GET", "/search?q=marsupial")).json.items.map((h: any) => h.item.name)).toContain("census.txt");
    expect((await ask(ADA, "GET", "/search?q=marsupial&content=false")).json.items).toEqual([]);
  });

  test("hand-over: the receiver sees the folder at the top and deleting it removes the leaver's drive", async () => {
    await ask(DEE, "POST", "/files", form({ file: new Blob(["handbook"]), name: "handbook.txt" }));
    await ask(DEE, "POST", "/folders", { name: "Clients" });
    const deeDrive = (await ask(DEE, "GET", "/drives/personal")).json.id;
    const done = await handOver(state, Actor.user({ id: ADA, email: "ada@example.com", roles: PEOPLE[ADA]?.roles ?? [] }), { id: DEE, name: "Dee Example", email: "dee@example.com" }, { id: BEN, name: "Ben Example" });
    expect(done).toBe(true);
    const root = await ask(BEN, "GET", "/items");
    const first = root.json.items[0];
    expect([first.name, first.handover?.from_name]).toEqual(["Dee Example", "Dee Example"]);
    const inside = await ask(BEN, "GET", `/items?parent_id=${enc(first.id)}`);
    expect(inside.json.folder.handover?.from_name).toBe("Dee Example");
    expect(inside.json.items.map((i: any) => i.name).toSorted()).toEqual(["Clients", "handbook.txt"]);
    expect((await ask(BEN, "GET", "/handovers")).json.items.length).toBe(1);
    const copy = await ask(BEN, "POST", `/items/${enc(inside.json.items.find((i: any) => i.name === "handbook.txt").id)}/copy`, { parent_id: (await ask(BEN, "GET", "/drives/personal")).json.root_id });
    expect(copy.status).toBe(201);
    expect((await ask(BEN, "DELETE", `/items/${enc(first.id)}`)).status).toBe(204);
    expect(engine.spaces.has(deeDrive)).toBe(false);
    expect((await ask(BEN, "GET", "/handovers")).json.items).toEqual([]);
    expect((await ask(BEN, "GET", "/items")).json.items.some((i: any) => i.handover !== null)).toBe(false);
    const trail = await state.db().sql.unsafe<{ actor_id: string; target: string; data: any }[]>(
      "SELECT actor_id::text AS actor_id, target, data FROM omz.audit_log WHERE action = 'drive.handover' ORDER BY id",
    );
    expect(trail.length).toBe(1);
    expect([trail[0]?.actor_id, trail[0]?.target, trail[0]?.data.receiver, trail[0]?.data.outcome]).toEqual([ADA, `person:${DEE}`, BEN, "done"]);
    expect(typeof trail[0]?.data.started_at).toBe("string");
    expect(typeof trail[0]?.data.ended_at).toBe("string");
  });

  test("hand-over: the engine sees the leaver as a leaver; a failure deletes nothing and is in the audit log", async () => {
    await ask(BEN, "POST", "/files", form({ file: new Blob(["plans"]), name: "plans.txt" }));
    const seen: unknown[] = [];
    const real = engine.handOver.bind(engine);
    engine.handOver = (leaver) => {
      seen.push(leaver);
      return Promise.reject(new Error("engine broke"));
    };
    try {
      const actor = Actor.user({ id: ADA, email: "ada@example.com", roles: PEOPLE[ADA]?.roles ?? [] });
      const failed = await handOver(state, actor, { id: BEN, name: "Ben Example", email: "ben@example.com" }, { id: ADA, name: "Ada Example" }).catch((error: unknown) => error);
      expect((failed as { code?: string }).code).toBe("drive_handover_failed");
    } finally {
      engine.handOver = real;
    }
    expect(seen).toEqual([{ kind: "person", person: BEN, leaver: true }]);
    expect((await ask(BEN, "GET", "/items")).json.items.map((i: any) => i.name)).toContain("plans.txt");
    const trail = await state.db().sql.unsafe<{ data: any }[]>("SELECT data FROM omz.audit_log WHERE action = 'drive.handover' AND target = $1", [`person:${BEN}`]);
    expect(trail.map((row) => row.data.outcome)).toEqual(["failed"]);
  });

  test("a personal drive past 90 % tells its owner once per crossing", async () => {
    const mine = (await ask(BEN, "GET", "/drives/personal")).json;
    const space = engine.spaces.get(mine.id);
    if (space === undefined) throw new Error("no drive");
    space.quota = mine.quota.used + 100;
    const quotaNotes = async () =>
      Number(
        (
          await state
            .db()
            .sql.unsafe<{ n: string }[]>("SELECT count(*)::text AS n FROM omz.notify_inbox WHERE person_id = $1 AND data->>'event' = 'drive.quota'", [BEN])
        )[0]?.n,
      );
    const big = await ask(BEN, "POST", "/files", form({ file: new Blob(["y".repeat(92)]), name: "big.txt" }));
    expect(big.status).toBe(201);
    expect(await quotaNotes()).toBe(1);
    await ask(BEN, "POST", "/files", form({ file: new Blob(["z"]), name: "more.txt" }));
    expect(await quotaNotes()).toBe(1);
    // Under again, then over again: told again.
    await ask(BEN, "DELETE", `/items/${enc(big.json.id)}`);
    await ask(BEN, "DELETE", "/drives/personal/trash");
    await ask(BEN, "POST", "/files", form({ file: new Blob(["s"]), name: "small.txt" }));
    await ask(BEN, "POST", "/files", form({ file: new Blob(["w".repeat(92)]), name: "big2.txt" }));
    expect(await quotaNotes()).toBe(2);
    space.quota = null;
  });

  test("a failing or stuck quota check never fails or holds the change", async () => {
    const mine = (await ask(BEN, "GET", "/drives/personal")).json;
    const failing = Object.assign(Object.create(engine) as FakeEngine, { drive: () => Promise.reject(new Error("engine down")) });
    await quotaWatch(state, failing, asPerson(BEN), mine.id);
    // A lookup that never answers on its own ends at QUOTA_CHECK_MS through its signal.
    const stuck = Object.assign(Object.create(engine) as FakeEngine, {
      drive: (_who: unknown, _id: string, signal?: AbortSignal) =>
        new Promise<never>((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })),
    });
    const started = Date.now();
    await quotaWatch(state, stuck, asPerson(BEN), mine.id);
    expect(Date.now() - started).toBeLessThan(QUOTA_CHECK_MS + 1_000);
  });

  test("deleting a person while Drive is installed but off stops with drive_off and hands nothing over", async () => {
    setConnector(() => Promise.reject(errors.off()));
    try {
      const actor = Actor.user({ id: ADA, email: "ada@example.com", roles: PEOPLE[ADA]?.roles ?? [] });
      const stopped = await handOver(state, actor, { id: BEN, name: "Ben Example", email: "ben@example.com" }, { id: ADA, name: "Ada Example" }).catch((error: unknown) => error);
      expect((stopped as { code?: string }).code).toBe("drive_off");
      // Someone who never used Drive is deleted as usual.
      expect(await handOver(state, actor, { id: "01a2911e-2000-7000-8000-0000000000ff", name: "Nobody Example", email: null }, { id: ADA, name: "Ada Example" })).toBe(false);
      setConnector(() => Promise.reject(errors.notInstalled()));
      expect(await handOver(state, actor, { id: BEN, name: "Ben Example", email: "ben@example.com" }, { id: ADA, name: "Ada Example" })).toBe(false);
    } finally {
      setConnector(() => Promise.resolve(engine));
    }
  });

  test("Drive's backups can go to a directory of their own", async () => {
    const { ENGINE } = await import("./engine.ts");
    expect(await ENGINE.dir(state)).toBeNull();
    const bad = await ask(ADA, "PATCH", "/admin/settings", { backup_dir: "backups/drive" });
    expect([bad.status, JSON.stringify(bad.json).includes("backup_dir")]).toEqual([400, true]);
    const set = await ask(ADA, "PATCH", "/admin/settings", { backup_dir: "/data/omz-backups/drive" });
    expect([set.status, set.json.backup_dir]).toEqual([200, "/data/omz-backups/drive"]);
    expect(await ENGINE.dir(state)).toBe("/data/omz-backups/drive");
    await ask(ADA, "PATCH", "/admin/settings", { backup_dir: null });
    expect(await ENGINE.dir(state)).toBeNull();
  });

  test("null clears: no quota, no expiry, no password", async () => {
    const mine = (await ask(BEN, "GET", "/drives/personal")).json;
    expect((await ask(ADA, "PUT", `/admin/quota/${BEN}`, { total: 1_000_000 })).json.total).toBe(1_000_000);
    expect((await ask(ADA, "PUT", `/admin/quota/${BEN}`, { total: null })).json.total).toBeNull();
    expect((await ask(ADA, "PUT", `/admin/quota/${BEN}`, {})).status).toBe(400);
    expect((await ask(BEN, "GET", `/drives/${enc(mine.id)}`)).json.quota.total).toBeNull();
    await ask(ADA, "PATCH", "/admin/settings", { default_quota: 5_000_000 });
    expect((await ask(ADA, "PATCH", "/admin/settings", { default_quota: null })).json.default_quota).toBeNull();
    const file = await ask(BEN, "POST", "/files", form({ file: new Blob(["n"]), name: "clears.txt" }));
    const link = await ask(BEN, "POST", `/items/${enc(file.json.id)}/links`, { role: "view", password: "Correct-Horse-1", expires_at: "2099-01-01T00:00:00Z" });
    const cleared = await ask(BEN, "PATCH", `/items/${enc(file.json.id)}/links/${enc(link.json.id)}`, { password: null, expires_at: null });
    expect([cleared.status, cleared.json.has_password, cleared.json.expires_at]).toEqual([200, false, null]);
  });

  test("an engine outage answers 503 drive_unavailable", async () => {
    engine.down = true;
    try {
      const answer = await ask(ADA, "GET", "/drives");
      expect([answer.status, answer.json.error.code]).toEqual([503, "drive_unavailable"]);
    } finally {
      engine.down = false;
    }
  });
});

describe("drive helpers", () => {
  test("text files are known by type or name", () => {
    expect(isText("text/plain", "a")).toBe(true);
    expect(isText("application/json; charset=utf-8", "a")).toBe(true);
    expect(isText(null, "notes.MD")).toBe(true);
    expect(isText("application/pdf", "a.pdf")).toBe(false);
  });

  test("every documented operation is served and every served route documented", async () => {
    const doc = spec().openapi() as { paths: Record<string, Record<string, { operationId: string }>> };
    const ops = Object.entries(doc.paths).flatMap(([path, item]) => Object.entries(item).map(([method, op]) => [method.toUpperCase(), path, op.operationId] as const));
    expect(ops.length).toBe(75);
    expect(new Set(ops.map(([, , id]) => id)).size).toBe(75);
    const served = moduleApp(testState([spec()], { authenticator: () => Promise.resolve(Actor.anonymous()) }), [spec()]);
    for (const [method, path] of ops) {
      const filled = path.replace(/\{[^}]+\}/gu, "x");
      const response = await served.request(filled, { method });
      expect(response.status === 404 && (await response.text()).includes("route"), `${method} ${path}`).toBe(false);
    }
  });
});

describe("storage numbers", () => {
  test("du gives Drive's own bytes", async () => {
    const { parseDu } = await import("./engine.ts");
    expect(parseDu("1536\t/var/lib/opencloud\n")).toBe(1536 * 1024);
    expect(parseDu("")).toBeNull();
    expect(parseDu("du: cannot read")).toBeNull();
  });
});

describe("file mentions", () => {
  test("item ids become mention ids of letters, digits and dashes, and back", async () => {
    const { itemIdOf, mentionId } = await import("./mention.ts");
    const item = "b6a83356-9f01-4bea-b35b-72bd57c78b19$994ed6b4-ca75-43b0-9850-739dacf7bd89!fe0d170e-87a5-46f6-9404-fa3e22567185";
    expect(mentionId(item)).toMatch(/^[A-Za-z0-9-]+$/u);
    expect(itemIdOf(mentionId(item))).toBe(item);
  });
});

describe("search snippets", () => {
  test("one line that starts shortly before the first match", async () => {
    const { snippetOf } = await import("./opencloud.ts");
    expect(snippetOf("Weekly notes\n\n- Kitchen <mark>layout</mark> agreed")).toBe("Weekly notes - Kitchen layout agreed");
    const long = `${"word ".repeat(30)}and then the <mark>crane</mark> arrives`;
    const cut = snippetOf(long);
    expect(cut.startsWith("…")).toBe(true);
    expect(cut).toContain("the crane arrives");
    expect(cut.length).toBeLessThan(80);
  });
});

describe("the issuer route", () => {
  test("a public IP the pod may not reach goes to the daemon; names, the node's own address and loopback need none", async () => {
    const { issuerRedirect } = await import("./engine.ts");
    expect(issuerRedirect("https://203.0.113.7:7443/kc/realms/omz", "10.0.0.5", 7443)).toEqual({
      from: { ip: "203.0.113.7", port: 7443 },
      to: { ip: "10.0.0.5", port: 7443 },
    });
    expect(issuerRedirect("https://203.0.113.7/kc/realms/omz", "10.0.0.5", 7443)?.from.port).toBe(443);
    expect(issuerRedirect("https://work.example.com/kc/realms/omz", "10.0.0.5", 7443)).toBeNull();
    expect(issuerRedirect("https://10.0.0.5:7443/kc/realms/omz", "10.0.0.5", 7443)).toBeNull();
    expect(issuerRedirect("https://127.0.0.1:7443/kc/realms/omz", "10.0.0.5", 7443)).toBeNull();
    expect(issuerRedirect("https://203.0.113.7:7443/kc/realms/omz", null, 7443)).toBeNull();
  });

  test("the engine takes its roles from OMZ's Drive permissions, the strongest first", async () => {
    const { proxyYaml } = await import("./engine.ts");
    expect(proxyYaml()).toBe(
      [
        "role_assignment:",
        "  driver: oidc",
        "  oidc_role_mapper:",
        "    role_claim: roles",
        "    role_mapping:",
        "      - role_name: admin",
        '        claim_value: "drive:admin"',
        "      - role_name: user",
        '        claim_value: "drive:write"',
        "      - role_name: user-light",
        '        claim_value: "drive:read"',
        "",
      ].join("\n"),
    );
  });

  test("the start command keeps the engine's admin password out of its output", async () => {
    const { command, service } = await import("./engine.ts");
    expect(command(true)).toContain(">/dev/null 2>&1");
    const pod = service({ admin_password: "pw", sync_url: "https://203.0.113.7:7446", issuer: "https://203.0.113.7:7443/kc/realms/omz", insecure: true, aliases: null, storage_class: "data", size_gib: 50 });
    const drive = pod.containers[0];
    expect(drive?.env.some(([key]) => key === "OC_ADMIN_PASSWORD")).toBe(false);
    expect(drive?.secretEnv.map(([key]) => key)).toEqual(["OC_ADMIN_PASSWORD"]);
    expect(pod.volumes.map((v) => [v.name, v.sizeGib, v.storageClass])).toEqual([
      ["omz-drive-data", 50, "data"],
      ["omz-drive-config", 1, "data"],
    ]);
    expect(pod.initContainers?.[0]?.sidecar).toBe(true);
  });
});
