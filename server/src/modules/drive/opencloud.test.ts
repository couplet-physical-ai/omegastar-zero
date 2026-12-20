import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { OmzError } from "../../core/index.ts";
import { asPerson } from "./backend.ts";
import { service } from "./engine.ts";
import { errors } from "./model.ts";
import { AVAILABLE_ROLES, OpenCloud, ROLES } from "./opencloud.ts";

// OpenCloud's rule for versions (reva's decomposedfs): listing and downloading them needs the role's ListFileVersions,
// restoring one RestoreFileVersion. Its default "Can view" and "Can edit" share roles carry neither, so the adapter
// shares with the same roles "including the history" and the engine offers them. A stand-in engine records what
// the adapter asks and refuses versions with 403, as the engine does for a role without them.

const FILE = "s$p!file1";
const FOLDER = "s$p!folder1";
const DRIVE = "s$p";
const BO = { kind: "person" as const, engine_id: "u-bo", name: "Bo Example", username: "bo", email: null };

const asked: { method: string; path: string; roles: string[] | null }[] = [];
/** The shares the stand-in engine holds on FILE: made before (the engine's plain roles), then made now. */
const SHARED = [ROLES.viewer, ROLES.fileEditor, ROLES.folderEditor, ROLES.viewerWithVersions, ROLES.fileEditorWithVersions, ROLES.folderEditorWithVersions];
let server: ReturnType<typeof Bun.serve> | null = null;
let engine: OpenCloud;

function multistatus(id: string, folder: boolean): string {
  return (
    '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:response>' +
    `<d:href>/dav/spaces/${encodeURIComponent(id)}</d:href><d:propstat><d:prop><oc:fileid>${id}</oc:fileid>` +
    `<oc:name>${folder ? "Plans" : "plan.txt"}</oc:name><d:resourcetype>${folder ? "<d:collection/>" : ""}</d:resourcetype>` +
    '<oc:permissions>RDNVW</oc:permissions></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>'
  );
}

async function answer(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = decodeURIComponent(url.pathname);
  let roles: string[] | null = null;
  if (req.method === "POST" && path.endsWith("/invite")) {
    const body = (await req.json()) as { roles?: string[]; recipients?: { objectId: string }[] };
    roles = body.roles ?? null;
    asked.push({ method: req.method, path, roles });
    const user = { id: body.recipients?.[0]?.objectId ?? "", displayName: "Bo Example" };
    return Response.json({ value: [{ id: "perm-1", roles, grantedToV2: { user } }] });
  }
  if (req.method === "PATCH" && path.includes("/permissions/")) {
    const body = (await req.json()) as { roles?: string[] };
    roles = body.roles ?? null;
    asked.push({ method: req.method, path, roles });
    // One the reader may not change: the engine refuses it.
    if (path.endsWith("/perm-refused")) return Response.json({ error: { message: "denied" } }, { status: 403 });
    // A change that names no role answers the role the share has.
    const id = path.split("/").pop() ?? "";
    return Response.json({ id, roles: roles ?? [SHARED[Number(id.replace("perm-", ""))] ?? ROLES.viewer] });
  }
  asked.push({ method: req.method, path, roles });
  const user = { user: { id: "u-bo", displayName: "Bo Example" } };
  if (req.method === "GET" && path.endsWith("/root/permissions")) {
    const made = [ROLES.spaceViewer, ROLES.spaceViewerWithVersions, ROLES.spaceEditor, ROLES.manager];
    return Response.json({ value: made.map((role, n) => ({ id: `member-${n}`, roles: [role], grantedToV2: user })) });
  }
  if (req.method === "GET" && path.endsWith("/permissions")) {
    // Shares made before (the engine's plain roles) beside shares made now, and one the reader may not change.
    const value = SHARED.map((role, n) => ({ id: `perm-${n}`, roles: [role], grantedToV2: user }));
    return Response.json({ value: [...value, { id: "perm-refused", roles: [ROLES.viewer], grantedToV2: user }] });
  }
  if (path.startsWith("/remote.php/dav/meta/") && path.includes("/v")) return new Response("", { status: 403 });
  if (req.method === "PROPFIND" && path.startsWith("/dav/spaces/")) {
    const id = path.slice("/dav/spaces/".length);
    return new Response(multistatus(id, id === FOLDER), { status: 207, headers: { "content-type": "application/xml" } });
  }
  return new Response("", { status: 404 });
}

async function refusal(run: () => Promise<unknown>): Promise<OmzError> {
  try {
    await run();
  } catch (e) {
    if (e instanceof OmzError) return e;
    throw e;
  }
  throw new Error("expected a refusal");
}

describe("the OpenCloud adapter and the history of files", () => {
  beforeAll(() => {
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
    engine = new OpenCloud({
      base: `http://127.0.0.1:${server.port}`,
      tokens: { authorization: () => Promise.resolve("Bearer stand-in"), forget: () => {} },
    });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("shares and drive viewers get the roles including the history", async () => {
    asked.length = 0;
    const viewer = await engine.share(asPerson("ada"), FILE, BO, "viewer", null);
    const fileEditor = await engine.share(asPerson("ada"), FILE, BO, "editor", null);
    const folderEditor = await engine.share(asPerson("ada"), FOLDER, BO, "editor", null);
    const member = await engine.addMember(asPerson("ada"), DRIVE, BO, "viewer", null);
    const sent = asked.filter((a) => a.roles !== null).map((a) => a.roles);
    expect(sent).toEqual([[ROLES.viewerWithVersions], [ROLES.fileEditorWithVersions], [ROLES.folderEditorWithVersions], [ROLES.spaceViewerWithVersions]]);
    expect([viewer.role, fileEditor.role, folderEditor.role, member.role]).toEqual(["viewer", "editor", "editor", "viewer"]);
  });

  test("a share or drive viewer made with a plain role moves to the role including the history when read or changed", async () => {
    asked.length = 0;
    const listed = await engine.shares(asPerson("ada"), FILE);
    expect(listed.shares.map((sh) => [sh.id, sh.role])).toEqual([
      ["perm-0", "viewer"],
      ["perm-1", "editor"],
      ["perm-2", "editor"],
      ["perm-3", "viewer"],
      ["perm-4", "editor"],
      ["perm-5", "editor"],
      ["perm-refused", "viewer"],
    ]);
    const moved = () => asked.filter((a) => a.method === "PATCH" && a.roles !== null).map((a) => [a.path.split("/").pop(), a.roles?.[0]]);
    expect(moved()).toEqual([
      ["perm-0", ROLES.viewerWithVersions],
      ["perm-1", ROLES.fileEditorWithVersions],
      ["perm-2", ROLES.folderEditorWithVersions],
      ["perm-refused", ROLES.viewerWithVersions],
    ]);
    asked.length = 0;
    const members = await engine.members(asPerson("ada"), DRIVE);
    expect(members.map((m) => m.role)).toEqual(["viewer", "viewer", "editor", "manager"]);
    expect(moved()).toEqual([["member-0", ROLES.spaceViewerWithVersions]]);
    // A change that names no role moves it too; one that names a role sends the role including the history.
    asked.length = 0;
    const changed = await engine.updateShare(asPerson("ada"), FILE, "perm-0", { expires_at: null });
    expect(changed.role).toBe("viewer");
    expect(moved()).toEqual([["perm-0", ROLES.viewerWithVersions]]);
    asked.length = 0;
    await engine.updateShare(asPerson("ada"), FILE, "perm-3", { expires_at: null });
    expect(moved()).toEqual([]);
    await engine.updateShare(asPerson("ada"), FILE, "perm-3", { role: "editor" });
    expect(moved()).toEqual([["perm-3", ROLES.fileEditorWithVersions]]);
  });

  test("the engine offers its default roles and the ones including the history", () => {
    const pod = service({ admin_password: "pw", sync_url: "https://drive.example.com", issuer: "https://work.example.com/kc/realms/omz", insecure: false, aliases: null, storage_class: null, size_gib: 20 });
    const offered = pod.containers[0]?.env.find(([key]) => key === "GRAPH_AVAILABLE_ROLES")?.[1];
    expect(offered?.split(",")).toEqual([...AVAILABLE_ROLES]);
    // The engine's defaults stay, so shares made with them keep working.
    for (const id of [ROLES.viewer, ROLES.folderEditor, ROLES.fileEditor, ROLES.spaceViewer, ROLES.spaceEditor, ROLES.manager]) expect(AVAILABLE_ROLES).toContain(id);
    for (const id of [ROLES.viewerWithVersions, ROLES.fileEditorWithVersions, ROLES.folderEditorWithVersions, ROLES.spaceViewerWithVersions]) expect(AVAILABLE_ROLES).toContain(id);
  });

  test("a role without the history: listing and downloading versions is refused as such, restoring as a change", async () => {
    const list = await refusal(() => engine.versions(asPerson("bo"), FILE));
    expect([list.status(), list.code, list.message]).toEqual([403, "drive_denied", errors.historyDenied().message]);
    const content = await refusal(() => engine.content(asPerson("bo"), FILE, "v1", {}));
    expect([content.status(), content.code, content.message]).toEqual([403, "drive_denied", errors.historyDenied().message]);
    const restore = await refusal(() => engine.restoreVersion(asPerson("bo"), FILE, "v1"));
    expect([restore.status(), restore.code]).toEqual([403, "drive_denied"]);
    expect(restore.message).not.toBe(errors.historyDenied().message);
  });
});
