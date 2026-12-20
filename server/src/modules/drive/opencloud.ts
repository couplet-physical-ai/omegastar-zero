/**
 * The `Backend` on OpenCloud. Graph calls go through the generated LibreGraph client (`libre-graph-api-typescript-axios`,
 * Apache-2.0, our packaged fork). Folders, moves and copies go through the `webdav` client. The WebDAV answers it
 * has no helper for (listings by item id, trash, search, public links) are parsed with `fast-xml-parser`. Content
 * streams with plain `fetch`, so no file is held in memory. Every call carries the credential of the person it runs as,
 * which `tokens` gives (`accounts.ts`).
 */

import {
  Configuration,
  DrivesApi,
  DrivesGetDrivesApi,
  DrivesPermissionsApi,
  DrivesRootApi,
  GroupsApi,
  MeDriveApi,
  MeDrivesApi,
  MeUserApi,
  UserApi,
  type Drive,
  type Permission,
} from "libre-graph-api-typescript-axios";
import axios, { type AxiosInstance, isAxiosError } from "axios";
import { createClient, type WebDAVClient } from "webdav";
import { XMLParser } from "fast-xml-parser";

import { logger, OmzError } from "../../core/index.ts";
import type {
  Backend,
  ContentRequest,
  EngineAppToken,
  EngineIdentity,
  EngineLink,
  EngineMember,
  EnginePrincipal,
  EngineShare,
  EngineSharedItem,
  EngineUpload,
  Folder,
  HandedOver,
  NewEngineAppToken,
  PublicEntry,
  PublicListing,
  Who,
} from "./backend.ts";
import { quotedEtag, sameEtag } from "./backend.ts";
import { ROLES } from "./roles.ts";
import {
  type DriveItem,
  type DriveQuota,
  type DriveSearchHit,
  type DriveSpace,
  type DriveTrashEntry,
  type DriveVersion,
  errors,
  type LinkRole,
  type MemberRole,
  quotaState,
  type ShareRole,
} from "./model.ts";

const log = logger("omz_drive::opencloud");

/** The label the engine gives the app tokens its admin command makes, which Drive makes for itself (`accounts.ts`). */
const MINTED_LABEL = "Generated via CLI";

// The role ids live apart from this client, so the engine names them without loading it.
export { AVAILABLE_ROLES, ROLES } from "./roles.ts";

const EDITOR_ROLES: ReadonlySet<string> = new Set([
  ROLES.spaceEditor,
  ROLES.folderEditor,
  ROLES.fileEditor,
  ROLES.folderEditorWithVersions,
  ROLES.fileEditorWithVersions,
]);

/** The engine's `Authorization` header for a person or for Drive itself (`accounts.ts`). */
export interface Tokens {
  authorization(who: Who, signal?: AbortSignal): Promise<string>;
  /** Drops a cached credential after the engine refused it. */
  forget(who: Who): void;
}

/** What the server needs to reach OpenCloud. */
export interface OpenCloudOptions {
  /** Where the daemon reaches the engine, `http://<addr>:9200`. */
  base: string;
  tokens: Tokens;
  /** Test hook. */
  fetch?: typeof fetch;
}

const PROPS = [
  "d:getcontentlength",
  "d:getcontenttype",
  "d:getetag",
  "d:getlastmodified",
  "d:resourcetype",
  "oc:fileid",
  "oc:file-parent",
  "oc:name",
  "oc:permissions",
  "oc:size",
  "oc:share-types",
  "oc:has-preview",
];

function propfindBody(props: readonly string[]): string {
  return (
    '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop>' +
    props.map((p) => `<${p}/>`).join("") +
    "</d:prop></d:propfind>"
  );
}

const parser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: true,
  parseTagValue: false,
  // Search highlights carry line breaks as numeric character references.
  htmlEntities: true,
  isArray: (name) => name === "response" || name === "propstat" || name === "share-type",
});

type Props = Record<string, unknown>;

interface DavEntry {
  href: string;
  props: Props;
}

/** The `<d:response>` entries of a multistatus answer with their found (200) properties. */
export function multistatus(xml: string): DavEntry[] {
  const doc = parser.parse(xml) as { multistatus?: { response?: unknown[] } };
  const out: DavEntry[] = [];
  for (const raw of doc.multistatus?.response ?? []) {
    const response = raw as { href?: string; propstat?: { prop?: Props; status?: string }[] };
    const props: Props = {};
    for (const stat of response.propstat ?? []) {
      if (typeof stat.status === "string" && !stat.status.includes(" 200 ")) continue;
      Object.assign(props, stat.prop ?? {});
    }
    out.push({ href: String(response.href ?? ""), props });
  }
  return out;
}

function text(props: Props, key: string): string | null {
  const value = props[key];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "object") return null;
  return String(value);
}

function isFolder(props: Props): boolean {
  const type = props["resourcetype"];
  return typeof type === "object" && type !== null && "collection" in (type as object);
}

function iso(date: string | null): string | null {
  if (date === null) return null;
  const parsed = new Date(date);
  return Number.isNaN(parsed.getTime()) ? date : parsed.toISOString();
}

function driveOf(itemId: string): string {
  const bang = itemId.indexOf("!");
  return bang < 0 ? itemId : itemId.slice(0, bang);
}

/** A drive's root folder: its node part is the space part of the drive id (`<storage>$<space>!<space>`). */
export function isRootId(id: string): boolean {
  const bang = id.indexOf("!");
  if (bang < 0) return true;
  const space = id.slice(0, bang).split("$").pop() ?? "";
  return id.slice(bang + 1) === space;
}

/** The root folder's item id of a drive. */
export function rootIdOf(driveId: string): string {
  return driveId.includes("!") ? driveId : `${driveId}!${driveId.split("$").pop() ?? ""}`;
}

function enc(id: string): string {
  return encodeURIComponent(id);
}

/** An engine item as the API answers it. */
export function itemOf(props: Props, path: string): DriveItem {
  const id = text(props, "fileid") ?? "";
  const root = isRootId(id);
  const folder = isFolder(props);
  const permissions = text(props, "permissions") ?? "";
  const shareTypes = props["share-types"];
  const size = Number(text(props, "size") ?? text(props, "getcontentlength") ?? "0");
  return {
    id,
    drive_id: driveOf(id),
    parent_id: root ? null : text(props, "file-parent"),
    name: text(props, "name") ?? "",
    path: root ? "/" : path,
    kind: folder ? "folder" : "file",
    size: Number.isFinite(size) ? size : 0,
    mime_type: folder ? null : text(props, "getcontenttype"),
    etag: text(props, "getetag"),
    modified_at: iso(text(props, "getlastmodified")),
    modified_by: null,
    can_edit: folder ? /[CK]/u.test(permissions) : permissions.includes("W"),
    can_share: permissions.includes("R"),
    can_delete: permissions.includes("D"),
    shared: permissions.includes("S") || (typeof shareTypes === "object" && shareTypes !== null && Object.keys(shareTypes).length > 0),
    has_preview: text(props, "has-preview") === "1",
    handover: null,
  };
}

function quotaOf(raw: Drive["quota"]): DriveQuota {
  const total = raw?.total === undefined || raw.total === 0 ? null : Number(raw.total);
  const used = Number(raw?.used ?? 0);
  return {
    total,
    used,
    remaining: total === null ? null : Math.max(total - used, 0),
    state: (raw?.state as DriveQuota["state"] | undefined) ?? quotaState(used, total),
  };
}

function memberRoleOf(roles: readonly string[] | undefined): MemberRole {
  const role = roles?.[0];
  if (role === ROLES.manager) return "manager";
  if (role !== undefined && EDITOR_ROLES.has(role)) return "editor";
  return "viewer";
}

/**
 * The role including the history for a share or drive viewer made with the engine's plain role (before OMZ used
 * them), or null when it has one already.
 */
export function historyRole(roles: readonly string[] | undefined): string | null {
  const role = roles?.[0];
  if (role === ROLES.viewer) return ROLES.viewerWithVersions;
  if (role === ROLES.folderEditor) return ROLES.folderEditorWithVersions;
  if (role === ROLES.fileEditor) return ROLES.fileEditorWithVersions;
  if (role === ROLES.spaceViewer) return ROLES.spaceViewerWithVersions;
  return null;
}

function shareRoleOf(roles: readonly string[] | undefined): ShareRole {
  return memberRoleOf(roles) === "viewer" ? "viewer" : "editor";
}

const LINK_TYPES: Record<LinkRole, string> = { view: "view", edit: "edit", upload: "createOnly" };

function linkRoleOf(type: string | undefined): LinkRole {
  if (type === "edit" || type === "upload") return "edit";
  if (type === "createOnly") return "upload";
  return "view";
}

/** The user and group ids a permission is granted to. */
function holders(permission: Permission): string[] {
  const out: string[] = [];
  for (const set of [permission.grantedToV2, ...(permission.grantedToIdentities ?? [])]) {
    if (set?.user?.id) out.push(set.user.id);
    if (set?.group?.id) out.push(set.group.id);
  }
  return out;
}

function principalOf(permission: Permission): EnginePrincipal {
  const user = permission.grantedToV2?.user;
  const group = permission.grantedToV2?.group;
  if (group !== undefined && group !== null) {
    return { kind: "group", engine_id: group.id ?? "", name: group.displayName ?? "", username: null, email: null };
  }
  return { kind: "person", engine_id: user?.id ?? "", name: user?.displayName ?? "", username: null, email: null };
}

/** Engine failures as the contract's errors. */
export function engineError(status: number, what = "item"): OmzError {
  if (status === 403) return errors.denied();
  if (status === 404) return errors.notFound(what);
  if (status === 405 || status === 409 || status === 412) return errors.nameTaken("an item of that name");
  if (status === 507) return errors.quota();
  if (status === 502 || status === 503 || status === 504) return errors.unavailable();
  return errors.engine(`the file engine answered ${status}`);
}

function caught(error: unknown, what = "item"): OmzError {
  if (error instanceof OmzError) return error;
  if (isAxiosError(error)) {
    const status = error.response?.status;
    if (status === undefined) return errors.unavailable();
    if (status === 400) {
      const message = (error.response?.data as { error?: { message?: string } } | undefined)?.error?.message ?? "";
      if (/not found|does not exist/iu.test(message)) return errors.notFound(what);
      if (/expiration date is in the past/iu.test(message)) return OmzError.field("invalid_body", "expires_at", "The expiry is in the past.");
      return OmzError.badRequest("bad_request", `the file engine refused it: ${message}`.slice(0, 300));
    }
    return engineError(status, what);
  }
  // The webdav client's errors carry the answer's `status`.
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number") return engineError(status, what);
  log.warn("the file engine failed", { error: String(error) });
  return errors.unavailable();
}

interface Session {
  authorization: string;
  axios: AxiosInstance;
  /** WebDAV at `<engine>/dav`: `/spaces/<item id>` is an item, `/spaces/<folder id>/<name>` a name in a folder. */
  dav: WebDAVClient;
}

export class OpenCloud implements Backend {
  readonly base: string;
  private readonly tokens: Tokens;
  private readonly fetcher: typeof fetch;
  private readonly identities = new Map<string, { at: number; identity: EngineIdentity }>();

  constructor(options: OpenCloudOptions) {
    this.base = options.base.replace(/\/+$/u, "");
    this.tokens = options.tokens;
    this.fetcher = options.fetch ?? fetch;
  }

  // ---- plumbing ----

  private async session(who: Who, signal?: AbortSignal): Promise<Session> {
    const authorization = await this.tokens.authorization(who, signal);
    const client = axios.create({ headers: { Authorization: authorization }, timeout: 60_000 });
    const dav = createClient(`${this.base}/dav`, { headers: { Authorization: authorization } });
    return { authorization, axios: client, dav };
  }

  private graph<T>(Api: new (configuration: Configuration, basePath: string, axios: AxiosInstance) => T, session: Session): T {
    return new Api(new Configuration({ basePath: `${this.base}/graph` }), `${this.base}/graph`, session.axios);
  }

  /** A raw request to the engine as `who`. */
  private async request(who: Who, path: string, init: Omit<RequestInit, "headers"> & { headers?: Record<string, string> } = {}): Promise<Response> {
    const headers: Record<string, string> = { ...init.headers, Authorization: await this.tokens.authorization(who, init.signal ?? undefined) };
    let response: Response;
    try {
      response = await this.fetcher(`${this.base}${path}`, { ...init, headers, redirect: "manual" });
    } catch (error) {
      if (init.signal?.aborted === true) throw error;
      log.warn("the file engine does not answer", { error: String(error) });
      throw errors.unavailable();
    }
    if (response.status === 401) {
      this.tokens.forget(who);
      await response.body?.cancel();
      throw errors.engine("the file engine refused the sign-in");
    }
    return response;
  }

  private async dav(who: Who, method: string, path: string, body: string | null, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<DavEntry[]> {
    const response = await this.request(who, path, {
      method,
      body,
      headers: { "content-type": "application/xml; charset=utf-8", ...headers },
      ...(signal === undefined ? {} : { signal }),
    });
    if (response.status !== 207) {
      await response.body?.cancel();
      throw engineError(response.status);
    }
    return multistatus(await response.text());
  }

  private async propfind(who: Who, path: string, depth: 0 | 1, signal?: AbortSignal): Promise<DavEntry[]> {
    return await this.dav(who, "PROPFIND", path, propfindBody(PROPS), { depth: String(depth) }, signal);
  }

  private async pathOf(who: Who, itemId: string, signal?: AbortSignal): Promise<string> {
    try {
      const entries = await this.dav(
        who,
        "PROPFIND",
        `/remote.php/dav/meta/${enc(itemId)}`,
        propfindBody(["oc:meta-path-for-user"]),
        { depth: "0" },
        signal,
      );
      const path = text(entries[0]?.props ?? {}, "meta-path-for-user");
      return path === null || path === "" ? "/" : path.startsWith("/") ? path : `/${path}`;
    } catch {
      return "/";
    }
  }

  private async done(response: Response, what = "item"): Promise<void> {
    await response.body?.cancel();
    if (response.status >= 400) throw engineError(response.status, what);
  }

  // ---- people ----

  async identity(who: Who, signal?: AbortSignal): Promise<EngineIdentity> {
    const key = who.kind === "system" ? "system" : who.person;
    const cached = this.identities.get(key);
    if (cached !== undefined && Date.now() - cached.at < 600_000) return cached.identity;
    try {
      const session = await this.session(who, signal);
      // The person and their personal drive are asked for at once.
      const [{ data: me }, { data: drives }] = await Promise.all([
        this.graph(MeUserApi, session).getOwnUser(undefined, { signal }),
        this.graph(MeDrivesApi, session).listMyDrives(undefined, "driveType eq 'personal'", { signal }),
      ]);
      const identity: EngineIdentity = {
        engine_user_id: me.id ?? "",
        personal_drive_id: drives.value?.[0]?.id ?? null,
        display_name: me.displayName ?? "",
      };
      this.identities.set(key, { at: Date.now(), identity });
      return identity;
    } catch (error) {
      throw caught(error, "person");
    }
  }

  // ---- drives ----

  private async spaceOf(who: Who, raw: Drive): Promise<DriveSpace> {
    const personal = raw.driveType === "personal";
    let role: MemberRole = "viewer";
    if (personal) {
      role = "manager";
    } else {
      const me = await this.identity(who);
      let permissions = raw.root?.permissions ?? [];
      if (!permissions.some((permission) => holders(permission).includes(me.engine_user_id)) && who.kind === "person") {
        // The drive answer may leave the members out; their own list has them.
        const session = await this.session(who);
        permissions = (await this.graph(DrivesRootApi, session).listPermissionsSpaceRoot(raw.id ?? "").catch(() => null))?.data.value ?? permissions;
      }
      let best = -1;
      for (const permission of permissions) {
        if (!holders(permission).includes(me.engine_user_id)) continue;
        const found = memberRoleOf(permission.roles);
        const rank = ["viewer", "editor", "manager"].indexOf(found);
        if (rank > best) {
          best = rank;
          role = found;
        }
      }
      if (who.kind === "system") role = "manager";
    }
    const owner = personal && who.kind === "person" && raw.owner?.user?.id === (await this.identity(who)).engine_user_id ? who.person : null;
    return {
      id: raw.id ?? "",
      kind: personal ? "personal" : "shared",
      name: raw.name ?? "",
      description: raw.description ?? null,
      root_id: rootIdOf(raw.root?.id ?? raw.id ?? ""),
      quota: quotaOf(raw.quota),
      role,
      owner_id: owner,
      created_at: raw.createdDateTime ?? null,
      modified_at: raw.lastModifiedDateTime ?? null,
    };
  }

  async drives(who: Who, signal?: AbortSignal): Promise<DriveSpace[]> {
    try {
      const session = await this.session(who, signal);
      const all = (await this.graph(MeDrivesApi, session).listMyDrives(undefined, undefined, { signal })).data.value ?? [];
      const kept = all.filter((d) => (d.driveType === "personal" || d.driveType === "project") && d.root?.deleted === undefined);
      return await Promise.all(kept.map((d) => this.spaceOf(who, d)));
    } catch (error) {
      throw caught(error, "drive");
    }
  }

  async drive(who: Who, driveId: string, signal?: AbortSignal): Promise<DriveSpace> {
    try {
      const session = await this.session(who, signal);
      const raw = (await this.graph(DrivesApi, session).getDrive(driveId, undefined, { signal })).data;
      return await this.spaceOf(who, raw);
    } catch (error) {
      throw caught(error, "drive");
    }
  }

  async createDrive(who: Who, init: { name: string; description: string | null; quota: number | null }): Promise<DriveSpace> {
    const { SYSTEM } = await import("./backend.ts");
    try {
      const system = await this.session(SYSTEM);
      const made = (
        await this.graph(DrivesApi, system).createDrive({
          name: init.name,
          ...(init.description === null ? {} : { description: init.description }),
          ...(init.quota === null ? {} : { quota: { total: init.quota } }),
        } as Drive)
      ).data;
      const driveId = made.id ?? "";
      if (who.kind === "person") {
        const me = await this.identity(who);
        await this.graph(DrivesRootApi, system).inviteSpaceRoot(driveId, {
          recipients: [{ objectId: me.engine_user_id, "@libre.graph.recipient.type": "user" }],
          roles: [ROLES.manager],
        });
        const systemId = (await this.identity(SYSTEM)).engine_user_id;
        const permissions = (await this.graph(DrivesRootApi, system).listPermissionsSpaceRoot(driveId)).data.value ?? [];
        for (const permission of permissions) {
          if (permission.grantedToV2?.user?.id === systemId && permission.id !== undefined) {
            await this.graph(DrivesRootApi, system).deletePermissionSpaceRoot(driveId, permission.id);
          }
        }
      }
      return await this.drive(who, driveId);
    } catch (error) {
      throw caught(error, "drive");
    }
  }

  async updateDrive(who: Who, driveId: string, patch: { name?: string; description?: string | null; quota?: number | null }): Promise<DriveSpace> {
    try {
      const session = await this.session(who);
      const body: Record<string, unknown> = {};
      if (patch.name !== undefined) body["name"] = patch.name;
      if (patch.description !== undefined) body["description"] = patch.description ?? "";
      if (patch.quota !== undefined) body["quota"] = { total: patch.quota ?? 0 };
      const raw = (await this.graph(DrivesApi, session).updateDrive(driveId, body as never)).data;
      return await this.spaceOf(who, raw);
    } catch (error) {
      throw caught(error, "drive");
    }
  }

  private async purge(who: Who, driveId: string): Promise<void> {
    const disabled = await this.request(who, `/graph/v1.0/drives/${enc(driveId)}`, { method: "DELETE" });
    await disabled.body?.cancel();
    if (disabled.status >= 400 && disabled.status !== 404) throw engineError(disabled.status, "drive");
    const purged = await this.request(who, `/graph/v1.0/drives/${enc(driveId)}`, { method: "DELETE", headers: { Purge: "T" } });
    await this.done(purged, "drive");
  }

  async deleteDrive(who: Who, driveId: string): Promise<void> {
    await this.purge(who, driveId);
  }

  async purgePersonalDrive(who: Who, driveId: string): Promise<void> {
    await this.purge(who, driveId);
  }

  async personalDrives(who: Who): Promise<{ drive_id: string; owner_engine_id: string; quota: DriveQuota }[]> {
    try {
      const session = await this.session(who);
      const all = (await this.graph(DrivesGetDrivesApi, session).listAllDrives(undefined, "driveType eq 'personal'")).data.value ?? [];
      return all.map((d) => ({ drive_id: d.id ?? "", owner_engine_id: d.owner?.user?.id ?? "", quota: quotaOf(d.quota) }));
    } catch (error) {
      throw caught(error, "drive");
    }
  }

  // ---- members ----

  private memberOf(driveId: string, permission: Permission): EngineMember {
    return {
      id: permission.id ?? "",
      drive_id: driveId,
      target: principalOf(permission),
      role: memberRoleOf(permission.roles),
      expires_at: permission.expirationDateTime ?? null,
    };
  }

  async members(who: Who, driveId: string): Promise<EngineMember[]> {
    try {
      const session = await this.session(who);
      const permissions = (await this.graph(DrivesRootApi, session).listPermissionsSpaceRoot(driveId)).data.value ?? [];
      const members: EngineMember[] = [];
      for (const permission of permissions.filter((p) => p.link === undefined || p.link === null)) {
        members.push(this.memberOf(driveId, await this.withHistory(permission, (id, roles) => this.graph(DrivesRootApi, session).updatePermissionSpaceRoot(driveId, id, { roles }))));
      }
      return members;
    } catch (error) {
      throw caught(error, "drive");
    }
  }

  private memberRoleId(role: MemberRole): string {
    return role === "manager" ? ROLES.manager : role === "editor" ? ROLES.spaceEditor : ROLES.spaceViewerWithVersions;
  }

  async addMember(who: Who, driveId: string, target: EnginePrincipal, role: MemberRole, expiresAt: string | null): Promise<EngineMember> {
    try {
      const session = await this.session(who);
      const made = (
        await this.graph(DrivesRootApi, session).inviteSpaceRoot(driveId, {
          recipients: [{ objectId: target.engine_id, "@libre.graph.recipient.type": target.kind === "group" ? "group" : "user" }],
          roles: [this.memberRoleId(role)],
          ...(expiresAt === null ? {} : { expirationDateTime: expiresAt }),
        })
      ).data.value?.[0];
      if (made === undefined) throw errors.engine("the file engine did not add the member");
      const member = this.memberOf(driveId, made);
      return { ...member, target: { ...member.target, name: member.target.name || target.name, username: target.username } };
    } catch (error) {
      throw caught(error, "drive");
    }
  }

  async updateMember(who: Who, driveId: string, memberId: string, patch: { role?: MemberRole; expires_at?: string | null }): Promise<EngineMember> {
    try {
      const session = await this.session(who);
      const body: Permission = {};
      if (patch.role !== undefined) body.roles = [this.memberRoleId(patch.role)];
      if (patch.expires_at !== undefined) body.expirationDateTime = patch.expires_at;
      const raw = (await this.graph(DrivesRootApi, session).updatePermissionSpaceRoot(driveId, memberId, body)).data;
      return this.memberOf(driveId, await this.withHistory(raw, (id, roles) => this.graph(DrivesRootApi, session).updatePermissionSpaceRoot(driveId, id, { roles })));
    } catch (error) {
      throw caught(error, "member");
    }
  }

  async removeMember(who: Who, driveId: string, memberId: string): Promise<void> {
    try {
      const session = await this.session(who);
      await this.graph(DrivesRootApi, session).deletePermissionSpaceRoot(driveId, memberId);
    } catch (error) {
      throw caught(error, "member");
    }
  }

  // ---- files and folders ----

  async item(who: Who, itemId: string, signal?: AbortSignal): Promise<DriveItem> {
    const [entries, path] = await Promise.all([this.propfind(who, `/dav/spaces/${enc(itemId)}`, 0, signal), this.pathOf(who, itemId, signal)]);
    const entry = entries[0];
    if (entry === undefined) throw errors.notFound("item");
    return itemOf(entry.props, path);
  }

  async list(who: Who, folderId: string, signal?: AbortSignal): Promise<Folder> {
    const [entries, path] = await Promise.all([this.propfind(who, `/dav/spaces/${enc(folderId)}`, 1, signal), this.pathOf(who, folderId, signal)]);
    const [self, ...rest] = entries;
    if (self === undefined) throw errors.notFound("folder");
    const folder = itemOf(self.props, path);
    if (folder.kind !== "folder") throw errors.notFound("folder");
    const base = path === "/" ? "" : path;
    const children = rest.map((entry) => itemOf(entry.props, `${base}/${text(entry.props, "name") ?? ""}`));
    const crumbs: { id: string; name: string }[] = [{ id: folder.id, name: folder.name }];
    let parent = folder.parent_id;
    for (let depth = 0; parent !== null && depth < 30 && !crumbs.some((c) => c.id === parent); depth += 1) {
      let found: DavEntry | undefined;
      try {
        found = (await this.propfind(who, `/dav/spaces/${enc(parent)}`, 0, signal))[0];
      } catch {
        break;
      }
      if (found === undefined) break;
      const at = text(found.props, "fileid") ?? parent;
      crumbs.unshift({ id: at, name: text(found.props, "name") ?? "" });
      parent = isRootId(at) ? null : text(found.props, "file-parent");
    }
    return { folder, children, crumbs };
  }

  async childByName(who: Who, folderId: string, name: string): Promise<DriveItem | null> {
    try {
      const entries = await this.propfind(who, `/dav/spaces/${enc(folderId)}/${encodeURIComponent(name)}`, 0);
      const entry = entries[0];
      return entry === undefined ? null : itemOf(entry.props, `/${name}`);
    } catch (error) {
      if (error instanceof OmzError && error.kind === "not_found") return null;
      throw error;
    }
  }

  async createFolder(who: Who, parentId: string, name: string): Promise<DriveItem> {
    try {
      const session = await this.session(who);
      await session.dav.createDirectory(davName(parentId, name));
    } catch (error) {
      throw caught(error, "folder");
    }
    const made = await this.childByName(who, parentId, name);
    if (made === null) throw errors.engine("the new folder is missing");
    return made;
  }

  async move(who: Who, itemId: string, to: { parent_id?: string | null; name?: string | null }): Promise<DriveItem> {
    const current = await this.item(who, itemId);
    const parent = to.parent_id ?? current.parent_id;
    if (parent === null) throw errors.denied();
    if (driveOf(parent) !== driveOf(itemId)) throw errors.crossDriveMove();
    try {
      const session = await this.session(who);
      await session.dav.moveFile(`/spaces/${itemId}`, davName(parent, to.name ?? current.name), { overwrite: false });
    } catch (error) {
      throw caught(error);
    }
    return await this.item(who, itemId);
  }

  async copy(who: Who, itemId: string, parentId: string, name: string): Promise<DriveItem> {
    try {
      const session = await this.session(who);
      await session.dav.copyFile(`/spaces/${itemId}`, davName(parentId, name), { overwrite: false });
    } catch (error) {
      throw caught(error);
    }
    const made = await this.childByName(who, parentId, name);
    if (made === null) throw errors.engine("the copy is missing");
    return made;
  }

  async remove(who: Who, itemId: string): Promise<void> {
    await this.done(await this.request(who, `/dav/spaces/${enc(itemId)}`, { method: "DELETE" }));
  }

  async put(who: Who, parentId: string, name: string, body: Uint8Array, replace: boolean): Promise<DriveItem> {
    const headers: Record<string, string> = { "content-length": String(body.length), "content-type": "application/octet-stream" };
    const existing = await this.childByName(who, parentId, name);
    if (existing !== null && (!replace || existing.kind === "folder")) throw errors.nameTaken(name);
    const response = await this.request(who, `/dav/spaces/${enc(parentId)}/${encodeURIComponent(name)}`, { method: "PUT", body, headers });
    await response.body?.cancel();
    if (response.status === 412) throw errors.nameTaken(name);
    if (response.status >= 400) throw engineError(response.status);
    const made = await this.childByName(who, parentId, name);
    if (made === null) throw errors.engine("the new file is missing");
    return made;
  }

  async replaceContent(who: Who, itemId: string, body: Uint8Array, ifMatch: string | null = null): Promise<DriveItem> {
    const item = await this.item(who, itemId);
    if (item.kind !== "file") throw errors.notFound("file");
    if (ifMatch !== null && item.etag !== null && !sameEtag(ifMatch, item.etag)) throw errors.changed();
    const headers: Record<string, string> = { "content-length": String(body.length), "content-type": "application/octet-stream" };
    // The engine checks again as it writes, so a change between the two checks is caught too.
    if (ifMatch !== null) headers["if-match"] = quotedEtag(item.etag ?? ifMatch);
    const response = await this.request(who, `/dav/spaces/${enc(itemId)}`, { method: "PUT", body, headers });
    if (response.status === 412) {
      await response.body?.cancel();
      throw errors.changed();
    }
    await this.done(response);
    return await this.item(who, itemId);
  }

  async content(who: Who, itemId: string, versionId: string | null, request: ContentRequest): Promise<Response> {
    const headers: Record<string, string> = {};
    if (request.range) headers["range"] = request.range;
    if (request.ifRange) headers["if-range"] = request.ifRange;
    if (request.ifNoneMatch) headers["if-none-match"] = request.ifNoneMatch;
    const signal = request.signal === undefined ? {} : { signal: request.signal };
    if (versionId !== null) {
      const response = await this.request(who, `/remote.php/dav/meta/${enc(itemId)}/v/${encodeURIComponent(versionId)}`, { headers, ...signal });
      if (response.status === 403) {
        await response.body?.cancel();
        throw errors.historyDenied();
      }
      return response;
    }
    const item = await this.item(who, itemId, request.signal);
    if (item.kind === "folder") {
      return await this.request(who, `/archiver?id=${enc(itemId)}`, { headers, ...signal });
    }
    return await this.request(who, `/dav/spaces/${enc(itemId)}`, { headers, ...signal });
  }

  async preview(who: Who, itemId: string, size: number, signal?: AbortSignal): Promise<Response | null> {
    const response = await this.request(who, `/dav/spaces/${enc(itemId)}?preview=1&a=1&x=${size}&y=${size}`, signal === undefined ? {} : { signal });
    if (response.status === 404 || response.status === 400 || response.status === 501 || response.status === 415) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw engineError(response.status);
    }
    return response;
  }

  // ---- uploads (tus 1.0.0) ----

  /** The engine's upload address as the daemon reaches it: the engine names it under its public address. */
  private local(url: string): string {
    const parsed = new URL(url, this.base);
    return `${this.base}${parsed.pathname}${parsed.search}`;
  }

  async uploadStart(who: Who, parentId: string, name: string, size: number): Promise<EngineUpload> {
    const metadata = `filename ${Buffer.from(name, "utf8").toString("base64")}`;
    const response = await this.request(who, `/remote.php/dav/spaces/${enc(parentId)}`, {
      method: "POST",
      headers: { "tus-resumable": "1.0.0", "upload-length": String(size), "upload-metadata": metadata, "content-length": "0" },
    });
    await response.body?.cancel();
    if (response.status !== 201) throw engineError(response.status);
    const location = response.headers.get("location");
    if (location === null) throw errors.engine("the file engine gave no upload address");
    return { url: this.local(location) };
  }

  async uploadChunk(who: Who, upload: EngineUpload, offset: number, body: ReadableStream<Uint8Array> | Uint8Array, length: number, signal?: AbortSignal): Promise<number> {
    const authorization = await this.tokens.authorization(who, signal);
    let response: Response;
    try {
      response = await this.fetcher(this.local(upload.url), {
        method: "PATCH",
        body,
        headers: {
          Authorization: authorization,
          "tus-resumable": "1.0.0",
          "upload-offset": String(offset),
          "content-type": "application/offset+octet-stream",
          "content-length": String(length),
        },
        ...(signal === undefined ? {} : { signal }),
        // A stream body needs half duplex.
        duplex: "half",
      } as RequestInit);
    } catch (error) {
      if (signal?.aborted === true) throw error;
      throw errors.unavailable();
    }
    await response.body?.cancel();
    if (response.status === 409) throw errors.uploadOffset(Number(response.headers.get("upload-offset") ?? offset));
    if (response.status !== 204 && response.status !== 200) throw engineError(response.status);
    return Number(response.headers.get("upload-offset") ?? offset + length);
  }

  async uploadOffset(who: Who, upload: EngineUpload): Promise<number> {
    const response = await this.fetcher(this.local(upload.url), { method: "HEAD", headers: { Authorization: await this.tokens.authorization(who), "tus-resumable": "1.0.0" } });
    if (response.status >= 400) throw engineError(response.status, "upload");
    return Number(response.headers.get("upload-offset") ?? 0);
  }

  async uploadCancel(who: Who, upload: EngineUpload): Promise<void> {
    const response = await this.fetcher(this.local(upload.url), { method: "DELETE", headers: { Authorization: await this.tokens.authorization(who), "tus-resumable": "1.0.0" } });
    await response.body?.cancel();
  }

  // ---- sharing ----

  async shares(who: Who, itemId: string): Promise<{ shares: EngineShare[]; links: EngineLink[] }> {
    try {
      const session = await this.session(who);
      const permissions = (await this.graph(DrivesPermissionsApi, session).listPermissions(driveOf(itemId), itemId)).data.value ?? [];
      const shares: EngineShare[] = [];
      const links: EngineLink[] = [];
      for (const permission of permissions) {
        if (permission.link !== undefined && permission.link !== null) {
          links.push(this.linkOf(itemId, permission));
        } else if (permission.grantedToV2 !== undefined) {
          if ((permission as { "@libre.graph.permissions.actions"?: unknown })["@libre.graph.permissions.actions"] !== undefined && permission.roles === undefined) continue;
          shares.push(this.shareOf(itemId, await this.withHistory(permission, (id, roles) => this.graph(DrivesPermissionsApi, session).updatePermission(driveOf(itemId), itemId, id, { roles }))));
        }
      }
      return { shares, links };
    } catch (error) {
      throw caught(error);
    }
  }

  private shareOf(itemId: string, permission: Permission): EngineShare {
    return {
      id: permission.id ?? "",
      item_id: itemId,
      target: principalOf(permission),
      role: shareRoleOf(permission.roles),
      expires_at: permission.expirationDateTime ?? null,
      created_at: permission.createdDateTime ?? null,
    };
  }

  private linkOf(itemId: string, permission: Permission): EngineLink {
    const url = permission.link?.webUrl ?? "";
    return {
      id: permission.id ?? "",
      item_id: itemId,
      token: url.split("/").findLast((part) => part !== "") ?? "",
      role: linkRoleOf(permission.link?.type),
      has_password: permission.hasPassword === true,
      expires_at: permission.expirationDateTime ?? null,
      name: permission.link?.["@libre.graph.displayName"] ?? null,
      created_at: permission.createdDateTime ?? null,
    };
  }

  /**
   * A share or drive viewer made with the engine's plain role moves to the same role including the history
   * the next time it is read or changed (once). A refusal (the reader may not change it) leaves it as it is.
   */
  private async withHistory(permission: Permission, update: (id: string, roles: string[]) => Promise<{ data: Permission }>): Promise<Permission> {
    const next = historyRole(permission.roles ?? undefined);
    if (next === null || permission.id === undefined) return permission;
    try {
      return { ...permission, ...(await update(permission.id, [next])).data };
    } catch (error) {
      log.info("a share keeps its role without versions", { error: caught(error, "share").message });
      return permission;
    }
  }

  private async shareRoleId(who: Who, itemId: string, role: ShareRole): Promise<string> {
    if (role === "viewer") return ROLES.viewerWithVersions;
    return (await this.item(who, itemId)).kind === "folder" ? ROLES.folderEditorWithVersions : ROLES.fileEditorWithVersions;
  }

  async share(who: Who, itemId: string, target: EnginePrincipal, role: ShareRole, expiresAt: string | null): Promise<EngineShare> {
    try {
      const session = await this.session(who);
      const made = (
        await this.graph(DrivesPermissionsApi, session).invite(driveOf(itemId), itemId, {
          recipients: [{ objectId: target.engine_id, "@libre.graph.recipient.type": target.kind === "group" ? "group" : "user" }],
          roles: [await this.shareRoleId(who, itemId, role)],
          ...(expiresAt === null ? {} : { expirationDateTime: expiresAt }),
        })
      ).data.value?.[0];
      if (made === undefined) throw errors.engine("the file engine did not share it");
      const share = this.shareOf(itemId, made);
      return { ...share, target: { ...share.target, name: share.target.name || target.name, username: target.username } };
    } catch (error) {
      throw caught(error);
    }
  }

  async updateShare(who: Who, itemId: string, shareId: string, patch: { role?: ShareRole; expires_at?: string | null }): Promise<EngineShare> {
    try {
      const session = await this.session(who);
      const body: Permission = {};
      if (patch.role !== undefined) body.roles = [await this.shareRoleId(who, itemId, patch.role)];
      if (patch.expires_at !== undefined) body.expirationDateTime = patch.expires_at;
      const raw = (await this.graph(DrivesPermissionsApi, session).updatePermission(driveOf(itemId), itemId, shareId, body)).data;
      return this.shareOf(itemId, await this.withHistory(raw, (id, roles) => this.graph(DrivesPermissionsApi, session).updatePermission(driveOf(itemId), itemId, id, { roles })));
    } catch (error) {
      throw caught(error, "share");
    }
  }

  async unshare(who: Who, itemId: string, shareId: string): Promise<void> {
    try {
      const session = await this.session(who);
      await this.graph(DrivesPermissionsApi, session).deletePermission(driveOf(itemId), itemId, shareId);
    } catch (error) {
      throw caught(error, "share");
    }
  }

  async createLink(who: Who, itemId: string, init: { role: LinkRole; password: string | null; expires_at: string | null; name: string | null }): Promise<EngineLink> {
    try {
      const session = await this.session(who);
      const raw = (
        await this.graph(DrivesPermissionsApi, session).createLink(driveOf(itemId), itemId, {
          type: LINK_TYPES[init.role] as never,
          ...(init.password === null ? {} : { password: init.password }),
          ...(init.expires_at === null ? {} : { expirationDateTime: init.expires_at }),
          ...(init.name === null ? {} : { displayName: init.name }),
        })
      ).data;
      return this.linkOf(itemId, raw);
    } catch (error) {
      throw caught(error, "link");
    }
  }

  async updateLink(
    who: Who,
    itemId: string,
    linkId: string,
    patch: { role?: LinkRole; password?: string | null; expires_at?: string | null; name?: string | null },
  ): Promise<EngineLink> {
    try {
      const session = await this.session(who);
      const api = this.graph(DrivesPermissionsApi, session);
      let raw: Permission | null = null;
      if (patch.role !== undefined) raw = (await api.updatePermission(driveOf(itemId), itemId, linkId, { link: { type: LINK_TYPES[patch.role] as never } })).data;
      if (patch.name !== undefined) raw = (await api.updatePermission(driveOf(itemId), itemId, linkId, { link: { "@libre.graph.displayName": patch.name ?? "" } as never })).data;
      if (patch.expires_at !== undefined) raw = (await api.updatePermission(driveOf(itemId), itemId, linkId, { expirationDateTime: patch.expires_at } as Permission)).data;
      if (patch.password !== undefined) {
        raw = (await api.setPermissionPassword(driveOf(itemId), itemId, linkId, { password: patch.password ?? "" })).data;
      }
      if (raw === null) {
        const found = (await this.shares(who, itemId)).links.find((link) => link.id === linkId);
        if (found === undefined) throw errors.notFound("link");
        return found;
      }
      return this.linkOf(itemId, raw);
    } catch (error) {
      throw caught(error, "link");
    }
  }

  async deleteLink(who: Who, itemId: string, linkId: string): Promise<void> {
    await this.unshare(who, itemId, linkId);
  }

  async sharedWithMe(who: Who): Promise<EngineSharedItem[]> {
    let received;
    try {
      const session = await this.session(who);
      received = (await this.graph(MeDriveApi, session).listSharedWithMe()).data.value ?? [];
    } catch (error) {
      throw caught(error);
    }
    const out = await Promise.all(
      received.map(async (raw) => {
        const remote = raw.remoteItem;
        if (remote?.id === undefined) return null;
        try {
          const item = await this.item(who, remote.id);
          const invite = remote.permissions?.[0];
          return {
            item,
            shared_by: invite?.invitation?.invitedBy?.user?.displayName ?? remote.createdBy?.user?.displayName ?? null,
            shared_at: invite?.createdDateTime ?? raw.lastModifiedDateTime ?? null,
          } satisfies EngineSharedItem;
        } catch {
          return null;
        }
      }),
    );
    return out.filter((entry): entry is EngineSharedItem => entry !== null).toSorted((a, b) => (b.shared_at ?? "").localeCompare(a.shared_at ?? ""));
  }

  // ---- trash ----

  async trash(who: Who, driveId: string): Promise<DriveTrashEntry[]> {
    const body = propfindBody([
      "oc:trashbin-original-filename",
      "oc:trashbin-original-location",
      "oc:trashbin-delete-datetime",
      "d:resourcetype",
      "d:getcontentlength",
      "oc:size",
    ]);
    const entries = await this.dav(who, "PROPFIND", `/remote.php/dav/spaces/trash-bin/${enc(driveId)}`, body, { depth: "1" });
    return entries
      .slice(1)
      .map((entry) => {
        const location = text(entry.props, "trashbin-original-location") ?? "";
        const name = text(entry.props, "trashbin-original-filename") ?? location.split("/").pop() ?? "";
        return {
          id: decodeURIComponent(entry.href.replace(/\/+$/u, "").split("/").pop() ?? ""),
          drive_id: driveId,
          name,
          kind: isFolder(entry.props) ? ("folder" as const) : ("file" as const),
          size: Number(text(entry.props, "size") ?? text(entry.props, "getcontentlength") ?? "0") || 0,
          original_path: `/${location.replace(/^\/+/u, "")}`,
          deleted_at: iso(text(entry.props, "trashbin-delete-datetime")),
        };
      })
      .toSorted((a, b) => (b.deleted_at ?? "").localeCompare(a.deleted_at ?? ""));
  }

  async restore(who: Who, driveId: string, entryId: string, to: { parent_id?: string | null; name?: string | null }): Promise<DriveItem> {
    const entry = (await this.trash(who, driveId)).find((e) => e.id === entryId);
    if (entry === undefined) throw errors.notFound("trash entry");
    const target = `${this.base}/remote.php/dav/spaces/${enc(driveId)}${entry.original_path.split("/").map(encodeURIComponent).join("/")}`;
    const response = await this.request(who, `/remote.php/dav/spaces/trash-bin/${enc(driveId)}/${encodeURIComponent(entryId)}`, {
      method: "MOVE",
      headers: { destination: target, overwrite: "F" },
    });
    await response.body?.cancel();
    if (response.status === 412) throw errors.nameTaken(entry.name);
    if (response.status >= 400) throw engineError(response.status, "trash entry");
    const restored = await this.dav(who, "PROPFIND", `/dav/spaces/${enc(driveId)}${entry.original_path.split("/").map(encodeURIComponent).join("/")}`, propfindBody(PROPS), { depth: "0" });
    const item = itemOf(restored[0]?.props ?? {}, entry.original_path);
    if ((to.parent_id ?? null) !== null || (to.name ?? null) !== null) return await this.move(who, item.id, to);
    return item;
  }

  async trashDelete(who: Who, driveId: string, entryId: string): Promise<void> {
    await this.done(await this.request(who, `/remote.php/dav/spaces/trash-bin/${enc(driveId)}/${encodeURIComponent(entryId)}`, { method: "DELETE" }), "trash entry");
  }

  async trashEmpty(who: Who, driveId: string): Promise<void> {
    await this.done(await this.request(who, `/remote.php/dav/spaces/trash-bin/${enc(driveId)}`, { method: "DELETE" }), "drive");
  }

  // ---- versions ----

  async versions(who: Who, itemId: string): Promise<DriveVersion[]> {
    const entries = await this.dav(who, "PROPFIND", `/remote.php/dav/meta/${enc(itemId)}/v`, propfindBody(["d:getcontentlength", "d:getlastmodified"]), { depth: "1" }).catch(
      (error: unknown) => {
        // The engine's 403 here: the person's role on the file carries no history (a share made before OMZ shared with it).
        throw error instanceof OmzError && error.status() === 403 ? errors.historyDenied() : error;
      },
    );
    return entries
      .slice(1)
      .map((entry) => ({
        id: decodeURIComponent(entry.href.replace(/\/+$/u, "").split("/").pop() ?? ""),
        item_id: itemId,
        size: Number(text(entry.props, "getcontentlength") ?? "0") || 0,
        modified_at: iso(text(entry.props, "getlastmodified")),
        modified_by: null,
      }))
      .toSorted((a, b) => (b.modified_at ?? "").localeCompare(a.modified_at ?? ""));
  }

  async restoreVersion(who: Who, itemId: string, versionId: string): Promise<DriveItem> {
    const response = await this.request(who, `/remote.php/dav/meta/${enc(itemId)}/v/${encodeURIComponent(versionId)}`, {
      method: "COPY",
      headers: { destination: `${this.base}/dav/spaces/${enc(itemId)}` },
    });
    if (response.status === 403) {
      await response.body?.cancel();
      throw errors.denied("you cannot restore versions of this file");
    }
    await this.done(response, "version");
    return await this.item(who, itemId);
  }

  // ---- search ----

  async search(who: Who, query: { q: string; drive_id: string | null; content: boolean; limit: number }): Promise<DriveSearchHit[]> {
    const term = query.q.replace(/["\\]/gu, " ").trim();
    if (term === "") return [];
    const pattern = query.content ? `(name:"*${term}*" OR content:"${term}")` : `name:"*${term}*"`;
    const body =
      '<?xml version="1.0"?><oc:search-files xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop>' +
      [...PROPS, "oc:highlights"].map((p) => `<${p}/>`).join("") +
      `</d:prop><oc:search><oc:pattern>${escapeXml(pattern)}</oc:pattern><oc:limit>${query.limit}</oc:limit></oc:search></oc:search-files>`;
    const path = query.drive_id === null ? "/remote.php/dav/spaces" : `/remote.php/dav/spaces/${enc(query.drive_id)}`;
    const entries = await this.dav(who, "REPORT", path, body);
    return entries.map((entry) => {
      const highlights = text(entry.props, "highlights");
      return {
        item: itemOf(entry.props, `/${text(entry.props, "name") ?? ""}`),
        snippet: highlights === null ? null : snippetOf(highlights),
      };
    });
  }

  // ---- users and groups ----

  async group(who: Who, name: string): Promise<EnginePrincipal | null> {
    try {
      const session = await this.session(who);
      const groups = (await this.graph(GroupsApi, session).listGroups(`"${name.replace(/"/gu, "")}"`)).data.value ?? [];
      const found = groups.find((g) => g.displayName === name);
      return found === undefined ? null : { kind: "group", engine_id: found.id ?? "", name, username: null, email: null };
    } catch (error) {
      throw caught(error, "group");
    }
  }

  async user(who: Who, engineUserId: string): Promise<EnginePrincipal | null> {
    try {
      const session = await this.session(who);
      const user = (await this.graph(UserApi, session).getUser(engineUserId)).data;
      return { kind: "person", engine_id: user.id ?? engineUserId, name: user.displayName ?? "", username: user.onPremisesSamAccountName ?? null, email: user.mail ?? null };
    } catch (error) {
      const failure = caught(error, "person");
      if (failure.kind === "not_found") return null;
      throw failure;
    }
  }

  // ---- app tokens ----

  async appTokens(who: Who): Promise<EngineAppToken[]> {
    const response = await this.request(who, "/auth-app/tokens");
    if (!response.ok) {
      await response.body?.cancel();
      throw engineError(response.status);
    }
    const raw = ((await response.json()) as { token?: string; label?: string; created_date?: string; expiration_date?: string }[] | null) ?? [];
    return raw
      .filter((t) => t.label !== MINTED_LABEL)
      .map((t) => ({ id: t.token ?? "", label: t.label ?? null, created_at: t.created_date ?? null, expires_at: t.expiration_date ?? null }));
  }

  async createAppToken(who: Who, expiresInDays: number, label: string | null): Promise<NewEngineAppToken> {
    const query = new URLSearchParams({ expiry: `${expiresInDays * 24}h` });
    if (label !== null) query.set("label", label);
    const response = await this.request(who, `/auth-app/tokens?${query.toString()}`, { method: "POST" });
    if (!response.ok) {
      await response.body?.cancel();
      throw engineError(response.status);
    }
    const made = (await response.json()) as { token?: string; label?: string; created_date?: string; expiration_date?: string };
    const listed = await this.appTokens(who).catch(() => []);
    const newest = listed.toSorted((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""))[0];
    return {
      id: newest?.id ?? "",
      label: made.label ?? label,
      created_at: made.created_date ?? newest?.created_at ?? null,
      expires_at: made.expiration_date ?? newest?.expires_at ?? null,
      token: made.token ?? "",
    };
  }

  async deleteAppToken(who: Who, id: string): Promise<void> {
    await this.done(await this.request(who, `/auth-app/tokens?${new URLSearchParams({ token: id }).toString()}`, { method: "DELETE" }), "app token");
  }

  // ---- public links ----

  private async publicRequest(token: string, password: string | null, path: string, init: Omit<RequestInit, "headers"> & { headers?: Record<string, string> }): Promise<Response> {
    const headers: Record<string, string> = { ...init.headers };
    if (password !== null) headers["authorization"] = `Basic ${Buffer.from(`public:${password}`).toString("base64")}`;
    const clean = path.split("/").filter((p) => p !== "" && p !== "." && p !== "..").map(encodeURIComponent).join("/");
    let response: Response;
    try {
      response = await this.fetcher(`${this.base}/dav/public-files/${encodeURIComponent(token)}${clean === "" ? "" : `/${clean}`}`, { ...init, headers, redirect: "manual" });
    } catch {
      throw errors.unavailable();
    }
    if (response.status === 401) {
      await response.body?.cancel();
      throw errors.passwordRequired();
    }
    if (response.status === 404 && clean === "") {
      await response.body?.cancel();
      throw errors.linkExpired();
    }
    return response;
  }

  async publicListing(token: string, password: string | null, path: string): Promise<PublicListing> {
    const props = [...PROPS, "oc:spaceid", "oc:public-link-permission", "oc:public-link-item-type", "oc:public-link-expiration"];
    const response = await this.publicRequest(token, password, path, {
      method: "PROPFIND",
      body: propfindBody(props),
      headers: { depth: "1", "content-type": "application/xml; charset=utf-8" },
    });
    if (response.status !== 207) {
      await response.body?.cancel();
      throw engineError(response.status);
    }
    const [self, ...rest] = multistatus(await response.text());
    if (self === undefined) throw errors.linkExpired();
    const permission = Number(text(self.props, "public-link-permission") ?? "1");
    const role: LinkRole = permission === 4 ? "upload" : (permission & 2) === 2 || (permission & 4) === 4 ? "edit" : "view";
    const base = path.replace(/\/+$/u, "");
    const items: PublicEntry[] = rest.map((entry) => {
      const name = text(entry.props, "name") ?? decodeURIComponent(entry.href.replace(/\/+$/u, "").split("/").pop() ?? "");
      const folder = isFolder(entry.props);
      return {
        name,
        kind: folder ? "folder" : "file",
        size: Number(text(entry.props, "size") ?? text(entry.props, "getcontentlength") ?? "0") || 0,
        mime_type: folder ? null : text(entry.props, "getcontenttype"),
        modified_at: iso(text(entry.props, "getlastmodified")),
        path: `${base}/${name}`,
      };
    });
    const rootId = text(self.props, "fileid");
    const rootDrive = text(self.props, "spaceid");
    const single = items[0];
    const singleProps = rest[0]?.props;
    if (base === "" && rootId === null && items.length === 1 && single !== undefined && singleProps !== undefined && text(singleProps, "public-link-item-type") === "file") {
      // A link to one file: the engine answers with a folder of no id that holds just that file, which carries
      // the link's permission and expiry.
      const own = Number(text(singleProps, "public-link-permission") ?? "1");
      const fileRole: LinkRole = (own & 2) === 2 || (own & 4) === 4 ? "edit" : "view";
      return { name: single.name, kind: "file", role: fileRole, expires_at: iso(text(singleProps, "public-link-expiration")), items, root: null };
    }
    return {
      name: text(self.props, "name") ?? "",
      kind: isFolder(self.props) ? "folder" : "file",
      role,
      expires_at: iso(text(self.props, "public-link-expiration")),
      items: role === "upload" ? [] : items,
      root: rootId !== null && rootDrive !== null ? { id: rootId, drive_id: rootDrive } : null,
    };
  }

  async publicContent(token: string, password: string | null, path: string, request: ContentRequest): Promise<Response> {
    const headers: Record<string, string> = {};
    if (request.range) headers["range"] = request.range;
    if (request.ifNoneMatch) headers["if-none-match"] = request.ifNoneMatch;
    return await this.publicRequest(token, password, path, { headers, ...(request.signal === undefined ? {} : { signal: request.signal }) });
  }

  async publicUpload(token: string, password: string | null, name: string, body: Uint8Array): Promise<void> {
    const response = await this.publicRequest(token, password, name, {
      method: "PUT",
      body,
      headers: { "content-length": String(body.length), "content-type": "application/octet-stream", "if-none-match": "*" },
    });
    await response.body?.cancel();
    if (response.status === 412) throw errors.nameTaken(name);
    if (response.status >= 400) throw engineError(response.status);
  }

  // ---- hand-over ----

  async handOver(leaver: Who, receiver: EnginePrincipal, folderName: string): Promise<HandedOver> {
    const identity = await this.identity(leaver);
    if (identity.personal_drive_id === null) throw errors.notFound("drive");
    const drive = await this.drive(leaver, identity.personal_drive_id);
    const root = await this.list(leaver, drive.root_id);
    const taken = new Set(root.children.map((c) => c.name));
    let name = folderName;
    for (let n = 2; taken.has(name); n += 1) name = `${folderName} (${n})`;
    const folder = await this.createFolder(leaver, drive.root_id, name);
    for (const child of root.children) {
      const response = await this.request(leaver, `/dav/spaces/${enc(child.id)}`, {
        method: "MOVE",
        headers: { destination: `${this.base}/dav/spaces/${enc(folder.id)}/${encodeURIComponent(child.name)}`, overwrite: "F" },
      });
      await this.done(response);
    }
    await this.share(leaver, folder.id, receiver, "editor", null);
    return { drive_id: drive.id, folder_id: folder.id, folder_name: name };
  }
}

function escapeXml(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

/** The WebDAV path of `name` in the folder `folderId`. */
function davName(folderId: string, name: string): string {
  return `/spaces/${folderId}/${name}`;
}

/** How much text a search snippet keeps before the first match. */
const SNIPPET_LEAD = 48;

/**
 * A search hit's snippet as one line of plain text that starts shortly before the first match. The engine marks
 * matches with `<mark>`. The match shows even when the list cuts the line short.
 */
export function snippetOf(highlights: string): string {
  const flat = highlights.replace(/\s+/gu, " ").trim();
  const at = flat.indexOf("<mark>");
  let start = 0;
  if (at > SNIPPET_LEAD) {
    const space = flat.indexOf(" ", at - SNIPPET_LEAD);
    start = space === -1 || space >= at ? at - SNIPPET_LEAD : space + 1;
  }
  const plain = flat.slice(start).replace(/<\/?mark>/gu, "");
  return start > 0 ? `…${plain}` : plain;
}
