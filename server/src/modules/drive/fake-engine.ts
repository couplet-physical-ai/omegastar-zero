/**
 * An in-memory file engine that answers the `Backend` calls the way OpenCloud does, for tests and for local
 * previews of the app. It keeps drives, folders, files with versions, shares, links, members and trash per drive.
 * It checks the same rules the engine checks: owners and managers change everything, editors change, viewers read.
 */

import { OmzError } from "../../core/index.ts";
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
  PublicListing,
  Who,
} from "./backend.ts";
import { sameEtag } from "./backend.ts";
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

interface Node {
  id: string;
  drive: string;
  parent: string | null;
  name: string;
  folder: boolean;
  data: Uint8Array;
  mime: string | null;
  modified: string;
  by: string;
  versions: { id: string; data: Uint8Array; modified: string; by: string }[];
  trashed: string | null;
  /** Where it was when trashed. */
  was: string | null;
}

/** A node's entity tag: it changes with every new content. */
const etagOf = (node: Node): string => `"${node.id}-${node.versions.length}-${node.data.length}"`;

interface Space {
  id: string;
  kind: "personal" | "shared";
  name: string;
  description: string | null;
  owner: string | null;
  quota: number | null;
  root: string;
  members: EngineMember[];
  created: string;
}

interface Share extends EngineShare {
  by: string;
  /** Made with a role including the history (as OMZ shares now); false for one made with the engine's plain roles. */
  history: boolean;
}

interface Link extends EngineLink {
  password: string | null;
}

let counter = 0;
function newId(prefix: string): string {
  counter += 1;
  return `${prefix}${counter.toString(36).padStart(6, "0")}`;
}

function now(): string {
  return new Date().toISOString();
}

const TEXT = /\.(txt|md|csv|json|log|xml|html|ts|js|yaml|yml)$/iu;

function mimeOf(name: string): string | null {
  const lower = name.toLowerCase();
  if (TEXT.test(lower)) return lower.endsWith(".md") ? "text/markdown" : lower.endsWith(".csv") ? "text/csv" : "text/plain";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".docx")) return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (lower.endsWith(".xlsx")) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  return "application/octet-stream";
}

/** The fake's people: who a person is to the engine. */
interface User {
  person: string;
  engine: string;
  name: string;
  email: string | null;
  personal: string;
  groups: string[];
}

export class FakeEngine implements Backend {
  readonly users = new Map<string, User>();
  readonly groups = new Map<string, { id: string; name: string; members: string[] }>();
  readonly spaces = new Map<string, Space>();
  readonly nodes = new Map<string, Node>();
  readonly sharesById = new Map<string, Share>();
  readonly linksById = new Map<string, Link>();
  readonly uploads = new Map<string, { parent: string; name: string; size: number; data: Uint8Array; offset: number; who: string }>();
  readonly tokens = new Map<string, { owner: string; token: EngineAppToken }>();
  /** Names people get when the engine first sees them. */
  readonly names = new Map<string, { name: string; email: string | null; groups?: string[] }>();
  /** Set to make every call fail as an engine outage. */
  down = false;

  // ---- people ----

  private account(who: Who): User {
    if (this.down) throw errors.unavailable();
    const person = who.kind === "system" ? "system" : who.person;
    let user = this.users.get(person);
    if (user === undefined) {
      const known = this.names.get(person);
      const engine = `u-${person}`;
      const spaceId = newId("d");
      const root = `${spaceId}!${newId("n")}`;
      const space: Space = {
        id: spaceId,
        kind: "personal",
        name: known?.name ?? person,
        description: null,
        owner: engine,
        quota: null,
        root,
        members: [],
        created: now(),
      };
      this.spaces.set(space.id, space);
      this.nodes.set(root, this.node(root, space.id, null, space.name, true, known?.name ?? person));
      user = { person, engine, name: known?.name ?? person, email: known?.email ?? null, personal: space.id, groups: [] };
      for (const group of known?.groups ?? []) {
        let found = [...this.groups.values()].find((g) => g.name === group);
        if (found === undefined) {
          found = { id: newId("g"), name: group, members: [] };
          this.groups.set(found.id, found);
        }
        found.members.push(engine);
        user.groups.push(found.id);
      }
      this.users.set(person, user);
    }
    return user;
  }

  private node(id: string, drive: string, parent: string | null, name: string, folder: boolean, by: string): Node {
    return { id, drive, parent, name, folder, data: new Uint8Array(), mime: folder ? null : mimeOf(name), modified: now(), by, versions: [], trashed: null, was: null };
  }

  private byEngine(engine: string): User | undefined {
    return [...this.users.values()].find((u) => u.engine === engine);
  }

  private principal(user: User): EnginePrincipal {
    return { kind: "person", engine_id: user.engine, name: user.name, username: user.person, email: user.email };
  }

  // ---- access ----

  /** The caller's role on a node: through the drive (owner, members) or a share on it or an ancestor. */
  private role(user: User, node: Node): MemberRole | null {
    const space = this.space(node.drive);
    if (user.person === "system") return "manager";
    if (space.owner === user.engine) return "manager";
    const member = space.members.find((m) => this.holds(user, m.target));
    let best: MemberRole | null = member?.role ?? null;
    for (let at: Node | undefined = node; at !== undefined; at = at.parent === null ? undefined : this.nodes.get(at.parent)) {
      for (const share of this.sharesById.values()) {
        if (share.item_id === at.id && this.holds(user, share.target)) best = rank(best, share.role);
      }
    }
    return best;
  }

  private holds(user: User, target: EnginePrincipal): boolean {
    return target.kind === "person" ? target.engine_id === user.engine : user.groups.includes(target.engine_id);
  }

  private space(id: string): Space {
    const space = this.spaces.get(id);
    if (space === undefined) throw errors.notFound("drive");
    return space;
  }

  private live(id: string): Node {
    const node = this.nodes.get(id);
    if (node === undefined || this.trashedUp(node)) throw errors.notFound("item");
    return node;
  }

  private trashedUp(node: Node): boolean {
    for (let at: Node | undefined = node; at !== undefined; at = at.parent === null ? undefined : this.nodes.get(at.parent)) {
      if (at.trashed !== null) return true;
    }
    return false;
  }

  private readable(who: Who, id: string): [User, Node, MemberRole] {
    const user = this.account(who);
    const node = this.live(id);
    const role = this.role(user, node);
    if (role === null) throw errors.notFound("item");
    return [user, node, role];
  }

  /**
   * OpenCloud's rule for a file's versions: listing and downloading them needs the role's ListFileVersions, restoring
   * one RestoreFileVersion. Owners, managers and drive editors have both, drive viewers the first (OMZ adds them
   * with the viewer role including the history). A share grants them only when made with a role including
   * the history: a viewer's the first, an editor's both.
   */
  private history(user: User, node: Node): { list: boolean; restore: boolean } {
    const space = this.space(node.drive);
    if (user.person === "system" || space.owner === user.engine) return { list: true, restore: true };
    const member = space.members.find((m) => this.holds(user, m.target));
    let list = member !== undefined;
    let restore = member !== undefined && member.role !== "viewer";
    for (let at: Node | undefined = node; at !== undefined; at = at.parent === null ? undefined : this.nodes.get(at.parent)) {
      for (const share of this.sharesById.values()) {
        if (share.item_id !== at.id || !share.history || !this.holds(user, share.target)) continue;
        list = true;
        restore ||= share.role === "editor";
      }
    }
    return { list, restore };
  }

  /** Marks a share as made with the engine's plain roles, without the history (as shares made before OMZ's were). */
  withoutHistory(shareId: string): void {
    const share = this.sharesById.get(shareId);
    if (share === undefined) throw errors.notFound("share");
    share.history = false;
  }

  private writable(who: Who, id: string): [User, Node, MemberRole] {
    const found = this.readable(who, id);
    if (found[2] === "viewer") throw errors.denied();
    return found;
  }

  private pathOf(node: Node): string {
    const parts: string[] = [];
    for (let at: Node | undefined = node; at !== undefined && at.parent !== null; at = this.nodes.get(at.parent)) parts.unshift(at.name);
    return `/${parts.join("/")}`;
  }

  private sizeOf(node: Node): number {
    if (!node.folder) return node.data.length;
    let total = 0;
    for (const child of this.childrenOf(node.id)) total += this.sizeOf(child);
    return total;
  }

  private childrenOf(id: string): Node[] {
    return [...this.nodes.values()].filter((n) => n.parent === id && n.trashed === null);
  }

  private view(user: User, node: Node): DriveItem {
    const role = this.role(user, node) ?? "viewer";
    const shared = [...this.sharesById.values(), ...this.linksById.values()].some((s) => s.item_id === node.id);
    return {
      id: node.id,
      drive_id: node.drive,
      parent_id: node.parent,
      name: node.name,
      path: this.pathOf(node),
      kind: node.folder ? "folder" : "file",
      size: this.sizeOf(node),
      mime_type: node.mime,
      etag: etagOf(node),
      modified_at: node.modified,
      modified_by: node.by,
      can_edit: role !== "viewer",
      can_share: role !== "viewer",
      can_delete: role !== "viewer" && node.parent !== null,
      shared,
      has_preview: !node.folder && (node.mime?.startsWith("image/") === true || node.mime?.startsWith("text/") === true),
      handover: null,
    };
  }

  private spaceView(user: User, space: Space): DriveSpace {
    const used = this.sizeOf(this.nodes.get(space.root) as Node);
    const quota: DriveQuota = {
      total: space.quota,
      used,
      remaining: space.quota === null ? null : Math.max(space.quota - used, 0),
      state: quotaState(used, space.quota),
    };
    const role = this.role(user, this.nodes.get(space.root) as Node) ?? "viewer";
    const owner = space.owner === null ? null : (this.byEngine(space.owner)?.person ?? null);
    return {
      id: space.id,
      kind: space.kind,
      name: space.name,
      description: space.description,
      root_id: space.root,
      quota,
      role,
      owner_id: owner,
      created_at: space.created,
      modified_at: space.created,
    };
  }

  private taken(parent: string, name: string, except?: string): boolean {
    return this.childrenOf(parent).some((n) => n.name === name && n.id !== except);
  }

  private checkQuota(space: Space, adding: number): void {
    if (space.quota === null) return;
    if (this.sizeOf(this.nodes.get(space.root) as Node) + adding > space.quota) throw errors.quota();
  }

  // ---- Backend ----

  async identity(who: Who): Promise<EngineIdentity> {
    const user = this.account(who);
    return Promise.resolve({ engine_user_id: user.engine, personal_drive_id: user.personal, display_name: user.name });
  }

  async drives(who: Who): Promise<DriveSpace[]> {
    const user = this.account(who);
    const out = [...this.spaces.values()]
      .filter((s) => s.owner === user.engine || (s.kind === "shared" && s.members.some((m) => this.holds(user, m.target))))
      .map((s) => this.spaceView(user, s));
    return Promise.resolve(out);
  }

  async drive(who: Who, driveId: string): Promise<DriveSpace> {
    const user = this.account(who);
    const space = this.space(driveId);
    if (this.role(user, this.nodes.get(space.root) as Node) === null) throw errors.notFound("drive");
    return Promise.resolve(this.spaceView(user, space));
  }

  async createDrive(who: Who, init: { name: string; description: string | null; quota: number | null }): Promise<DriveSpace> {
    const user = this.account(who);
    const spaceId = newId("d");
    const root = `${spaceId}!${newId("n")}`;
    const space: Space = { id: spaceId, kind: "shared", name: init.name, description: init.description, owner: null, quota: init.quota, root, members: [], created: now() };
    space.members.push({ id: newId("m"), drive_id: space.id, target: this.principal(user), role: "manager", expires_at: null });
    this.spaces.set(space.id, space);
    this.nodes.set(root, this.node(root, space.id, null, init.name, true, user.name));
    return Promise.resolve(this.spaceView(user, space));
  }

  async updateDrive(who: Who, driveId: string, patch: { name?: string; description?: string | null; quota?: number | null }): Promise<DriveSpace> {
    const user = this.account(who);
    const space = this.space(driveId);
    if (this.role(user, this.nodes.get(space.root) as Node) !== "manager") throw errors.denied();
    if (patch.name !== undefined) space.name = patch.name;
    if (patch.description !== undefined) space.description = patch.description;
    if (patch.quota !== undefined) space.quota = patch.quota;
    return Promise.resolve(this.spaceView(user, space));
  }

  async deleteDrive(who: Who, driveId: string): Promise<void> {
    const user = this.account(who);
    const space = this.space(driveId);
    if (space.kind !== "shared") throw errors.personalDrive();
    if (this.role(user, this.nodes.get(space.root) as Node) !== "manager") throw errors.denied();
    this.dropSpace(space);
    return Promise.resolve();
  }

  private dropSpace(space: Space): void {
    for (const node of this.nodes.values()) if (node.drive === space.id) this.nodes.delete(node.id);
    this.spaces.delete(space.id);
  }

  async purgePersonalDrive(who: Who, driveId: string): Promise<void> {
    if (who.kind !== "system") throw errors.denied();
    this.dropSpace(this.space(driveId));
    return Promise.resolve();
  }

  async personalDrives(who: Who): Promise<{ drive_id: string; owner_engine_id: string; quota: DriveQuota }[]> {
    const user = this.account(who);
    return Promise.resolve(
      [...this.spaces.values()]
        .filter((s) => s.kind === "personal" && s.owner !== null)
        .map((s) => ({ drive_id: s.id, owner_engine_id: s.owner as string, quota: this.spaceView(user, s).quota })),
    );
  }

  async members(who: Who, driveId: string): Promise<EngineMember[]> {
    void this.drive(who, driveId);
    return Promise.resolve([...this.space(driveId).members]);
  }

  async addMember(who: Who, driveId: string, target: EnginePrincipal, role: MemberRole, expiresAt: string | null): Promise<EngineMember> {
    const user = this.account(who);
    const space = this.space(driveId);
    if (space.kind !== "shared") throw errors.personalDrive();
    if (this.role(user, this.nodes.get(space.root) as Node) !== "manager") throw errors.denied();
    const member: EngineMember = { id: newId("m"), drive_id: driveId, target, role, expires_at: expiresAt };
    space.members.push(member);
    return Promise.resolve(member);
  }

  async updateMember(who: Who, driveId: string, memberId: string, patch: { role?: MemberRole; expires_at?: string | null }): Promise<EngineMember> {
    const user = this.account(who);
    const space = this.space(driveId);
    if (this.role(user, this.nodes.get(space.root) as Node) !== "manager") throw errors.denied();
    const member = space.members.find((m) => m.id === memberId);
    if (member === undefined) throw errors.notFound("member");
    if (patch.role !== undefined) member.role = patch.role;
    if (patch.expires_at !== undefined) member.expires_at = patch.expires_at;
    return Promise.resolve(member);
  }

  async removeMember(who: Who, driveId: string, memberId: string): Promise<void> {
    const user = this.account(who);
    const space = this.space(driveId);
    if (this.role(user, this.nodes.get(space.root) as Node) !== "manager") throw errors.denied();
    space.members = space.members.filter((m) => m.id !== memberId);
    return Promise.resolve();
  }

  async item(who: Who, itemId: string): Promise<DriveItem> {
    const [user, node] = this.readable(who, itemId);
    return Promise.resolve(this.view(user, node));
  }

  async list(who: Who, folderId: string): Promise<Folder> {
    const [user, node] = this.readable(who, folderId);
    if (!node.folder) throw errors.notFound("folder");
    const crumbs: { id: string; name: string }[] = [];
    for (let at: Node | undefined = node; at !== undefined; at = at.parent === null ? undefined : this.nodes.get(at.parent)) {
      if (this.role(user, at) === null) break;
      crumbs.unshift({ id: at.id, name: at.parent === null ? this.space(at.drive).name : at.name });
    }
    return Promise.resolve({ folder: this.view(user, node), children: this.childrenOf(node.id).map((n) => this.view(user, n)), crumbs });
  }

  async childByName(who: Who, folderId: string, name: string): Promise<DriveItem | null> {
    const [user] = this.readable(who, folderId);
    const found = this.childrenOf(folderId).find((n) => n.name === name);
    return Promise.resolve(found === undefined ? null : this.view(user, found));
  }

  async createFolder(who: Who, parentId: string, name: string): Promise<DriveItem> {
    const [user, parent] = this.writable(who, parentId);
    if (this.taken(parent.id, name)) throw errors.nameTaken(name);
    const node = this.node(`${parent.drive}!${newId("n")}`, parent.drive, parent.id, name, true, user.name);
    this.nodes.set(node.id, node);
    return Promise.resolve(this.view(user, node));
  }

  async move(who: Who, itemId: string, to: { parent_id?: string | null; name?: string | null }): Promise<DriveItem> {
    const [user, node] = this.writable(who, itemId);
    const parentId = to.parent_id ?? node.parent;
    if (parentId === null) throw errors.denied();
    const [, parent] = this.writable(who, parentId);
    if (parent.drive !== node.drive) throw errors.crossDriveMove();
    for (let at: Node | undefined = parent; at !== undefined; at = at.parent === null ? undefined : this.nodes.get(at.parent)) {
      if (at.id === node.id) throw OmzError.domain(409, "conflict", "a folder cannot move into itself", "Pick another folder.");
    }
    const name = to.name ?? node.name;
    if (this.taken(parent.id, name, node.id)) throw errors.nameTaken(name);
    node.parent = parent.id;
    node.name = name;
    node.modified = now();
    return Promise.resolve(this.view(user, node));
  }

  async copy(who: Who, itemId: string, parentId: string, name: string): Promise<DriveItem> {
    const [user, node] = this.readable(who, itemId);
    const [, parent] = this.writable(who, parentId);
    if (this.taken(parent.id, name)) throw errors.nameTaken(name);
    this.checkQuota(this.space(parent.drive), this.sizeOf(node));
    const copy = this.copyTree(node, parent, name, user.name);
    return Promise.resolve(this.view(user, copy));
  }

  private copyTree(node: Node, parent: Node, name: string, by: string): Node {
    const copy = this.node(`${parent.drive}!${newId("n")}`, parent.drive, parent.id, name, node.folder, by);
    copy.data = node.data;
    copy.mime = node.mime;
    this.nodes.set(copy.id, copy);
    for (const child of this.childrenOf(node.id)) this.copyTree(child, copy, child.name, by);
    return copy;
  }

  async remove(who: Who, itemId: string): Promise<void> {
    const [, node] = this.writable(who, itemId);
    if (node.parent === null) throw errors.denied();
    node.was = this.pathOf(node);
    node.trashed = now();
    return Promise.resolve();
  }

  async put(who: Who, parentId: string, name: string, body: Uint8Array, replace: boolean): Promise<DriveItem> {
    const [user, parent] = this.writable(who, parentId);
    const existing = this.childrenOf(parent.id).find((n) => n.name === name);
    if (existing !== undefined && (!replace || existing.folder)) throw errors.nameTaken(name);
    this.checkQuota(this.space(parent.drive), body.length);
    if (existing !== undefined) return this.replaceContent(who, existing.id, body);
    const node = this.node(`${parent.drive}!${newId("n")}`, parent.drive, parent.id, name, false, user.name);
    node.data = body;
    this.nodes.set(node.id, node);
    return Promise.resolve(this.view(user, node));
  }

  async replaceContent(who: Who, itemId: string, body: Uint8Array, ifMatch: string | null = null): Promise<DriveItem> {
    const [user, node] = this.writable(who, itemId);
    if (node.folder) throw errors.notFound("file");
    if (ifMatch !== null && !sameEtag(ifMatch, etagOf(node))) throw errors.changed();
    node.versions.unshift({ id: newId("v"), data: node.data, modified: node.modified, by: node.by });
    node.data = body;
    node.modified = now();
    node.by = user.name;
    return Promise.resolve(this.view(user, node));
  }

  async content(who: Who, itemId: string, versionId: string | null, request: ContentRequest): Promise<Response> {
    const [user, node] = this.readable(who, itemId);
    let data = node.data;
    if (versionId !== null) {
      if (!this.history(user, node).list) throw errors.historyDenied();
      const version = node.versions.find((v) => v.id === versionId);
      if (version === undefined) throw errors.notFound("version");
      data = version.data;
    }
    if (node.folder) data = new TextEncoder().encode(`zip of ${node.name}`);
    return Promise.resolve(answer(data, node.folder ? "application/zip" : (node.mime ?? "application/octet-stream"), `"${node.id}-${node.versions.length}"`, request));
  }

  async preview(who: Who, itemId: string): Promise<Response | null> {
    const [user, node] = this.readable(who, itemId);
    if (!this.view(user, node).has_preview) return Promise.resolve(null);
    // A 1×1 PNG.
    const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
    return Promise.resolve(new Response(png, { headers: { "content-type": "image/png" } }));
  }

  async uploadStart(who: Who, parentId: string, name: string, size: number): Promise<EngineUpload> {
    const [user, parent] = this.writable(who, parentId);
    this.checkQuota(this.space(parent.drive), size);
    const id = newId("t");
    this.uploads.set(id, { parent: parentId, name, size, data: new Uint8Array(size), offset: 0, who: user.person });
    return Promise.resolve({ url: `fake://${id}` });
  }

  async uploadChunk(who: Who, upload: EngineUpload, offset: number, body: ReadableStream<Uint8Array> | Uint8Array, length: number): Promise<number> {
    const held = this.held(upload);
    if (offset !== held.offset) throw errors.uploadOffset(held.offset);
    const bytes = body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer());
    if (bytes.length !== length || offset + length > held.size) throw OmzError.badRequest("bad_request", "the chunk does not fit the upload");
    held.data.set(bytes, offset);
    held.offset += length;
    if (held.offset === held.size) {
      this.uploads.delete(upload.url.slice("fake://".length));
      const existing = this.childrenOf(held.parent).find((n) => n.name === held.name);
      if (existing !== undefined) await this.replaceContent(who, existing.id, held.data);
      else await this.put(who, held.parent, held.name, held.data, false);
    }
    return held.offset;
  }

  private held(upload: EngineUpload) {
    const held = this.uploads.get(upload.url.slice("fake://".length));
    if (held === undefined) throw errors.notFound("upload");
    return held;
  }

  async uploadOffset(_who: Who, upload: EngineUpload): Promise<number> {
    return Promise.resolve(this.held(upload).offset);
  }

  async uploadCancel(_who: Who, upload: EngineUpload): Promise<void> {
    this.uploads.delete(upload.url.slice("fake://".length));
    return Promise.resolve();
  }

  async shares(who: Who, itemId: string): Promise<{ shares: EngineShare[]; links: EngineLink[] }> {
    this.readable(who, itemId);
    return Promise.resolve({
      shares: [...this.sharesById.values()].filter((s) => s.item_id === itemId).map(({ by: _by, history: _history, ...share }) => share),
      links: [...this.linksById.values()].filter((l) => l.item_id === itemId).map(({ password: _p, ...link }) => link),
    });
  }

  async share(who: Who, itemId: string, target: EnginePrincipal, role: ShareRole, expiresAt: string | null): Promise<EngineShare> {
    const [user] = this.writable(who, itemId);
    const share: Share = { id: newId("s"), item_id: itemId, target, role, expires_at: expiresAt, created_at: now(), by: user.engine, history: true };
    this.sharesById.set(share.id, share);
    const { by: _by, history: _history, ...out } = share;
    return Promise.resolve(out);
  }

  async updateShare(who: Who, itemId: string, shareId: string, patch: { role?: ShareRole; expires_at?: string | null }): Promise<EngineShare> {
    this.writable(who, itemId);
    const share = this.sharesById.get(shareId);
    if (share === undefined || share.item_id !== itemId) throw errors.notFound("share");
    if (patch.role !== undefined) {
      // A new role is one including the history.
      share.role = patch.role;
      share.history = true;
    }
    if (patch.expires_at !== undefined) share.expires_at = patch.expires_at;
    const { by: _by, history: _history, ...out } = share;
    return Promise.resolve(out);
  }

  async unshare(who: Who, itemId: string, shareId: string): Promise<void> {
    this.writable(who, itemId);
    if (this.sharesById.get(shareId)?.item_id !== itemId) throw errors.notFound("share");
    this.sharesById.delete(shareId);
    return Promise.resolve();
  }

  async createLink(who: Who, itemId: string, init: { role: LinkRole; password: string | null; expires_at: string | null; name: string | null }): Promise<EngineLink> {
    this.writable(who, itemId);
    const link: Link = {
      id: newId("l"),
      item_id: itemId,
      token: newId("tok"),
      role: init.role,
      has_password: init.password !== null,
      expires_at: init.expires_at,
      name: init.name,
      created_at: now(),
      password: init.password,
    };
    this.linksById.set(link.id, link);
    const { password: _p, ...out } = link;
    return Promise.resolve(out);
  }

  async updateLink(
    who: Who,
    itemId: string,
    linkId: string,
    patch: { role?: LinkRole; password?: string | null; expires_at?: string | null; name?: string | null },
  ): Promise<EngineLink> {
    this.writable(who, itemId);
    const link = this.linksById.get(linkId);
    if (link === undefined || link.item_id !== itemId) throw errors.notFound("link");
    if (patch.role !== undefined) link.role = patch.role;
    if (patch.password !== undefined) {
      link.password = patch.password;
      link.has_password = patch.password !== null;
    }
    if (patch.expires_at !== undefined) link.expires_at = patch.expires_at;
    if (patch.name !== undefined) link.name = patch.name;
    const { password: _p, ...out } = link;
    return Promise.resolve(out);
  }

  async deleteLink(who: Who, itemId: string, linkId: string): Promise<void> {
    this.writable(who, itemId);
    if (this.linksById.get(linkId)?.item_id !== itemId) throw errors.notFound("link");
    this.linksById.delete(linkId);
    return Promise.resolve();
  }

  async sharedWithMe(who: Who): Promise<EngineSharedItem[]> {
    const user = this.account(who);
    const out: EngineSharedItem[] = [];
    for (const share of this.sharesById.values()) {
      const node = this.nodes.get(share.item_id);
      if (node === undefined || this.trashedUp(node) || !this.holds(user, share.target)) continue;
      out.push({ item: this.view(user, node), shared_by: this.byEngine(share.by)?.name ?? null, shared_at: share.created_at });
    }
    return Promise.resolve(out.toSorted((a, b) => (b.shared_at ?? "").localeCompare(a.shared_at ?? "")));
  }

  async trash(who: Who, driveId: string): Promise<DriveTrashEntry[]> {
    const user = this.account(who);
    const space = this.space(driveId);
    if (this.role(user, this.nodes.get(space.root) as Node) === null) throw errors.notFound("drive");
    return Promise.resolve(
      [...this.nodes.values()]
        .filter((n) => n.drive === driveId && n.trashed !== null)
        .map((n) => ({
          id: n.id,
          drive_id: driveId,
          name: n.name,
          kind: n.folder ? ("folder" as const) : ("file" as const),
          size: this.sizeOf(n),
          original_path: n.was ?? `/${n.name}`,
          deleted_at: n.trashed,
        }))
        .toSorted((a, b) => (b.deleted_at ?? "").localeCompare(a.deleted_at ?? "")),
    );
  }

  async restore(who: Who, driveId: string, entryId: string, to: { parent_id?: string | null; name?: string | null }): Promise<DriveItem> {
    const user = this.account(who);
    const node = this.nodes.get(entryId);
    if (node === undefined || node.drive !== driveId || node.trashed === null) throw errors.notFound("trash entry");
    if (this.role(user, node) === "viewer" || this.role(user, node) === null) throw errors.denied();
    const parent = to.parent_id ?? node.parent;
    const name = to.name ?? node.name;
    if (parent !== null && this.taken(parent, name)) throw errors.nameTaken(name);
    node.parent = parent;
    node.name = name;
    node.trashed = null;
    node.was = null;
    return Promise.resolve(this.view(user, node));
  }

  async trashDelete(who: Who, driveId: string, entryId: string): Promise<void> {
    const node = this.nodes.get(entryId);
    if (node === undefined || node.drive !== driveId || node.trashed === null) throw errors.notFound("trash entry");
    const user = this.account(who);
    if (this.role(user, this.nodes.get(this.space(driveId).root) as Node) === null) throw errors.notFound("drive");
    this.dropTree(node);
    return Promise.resolve();
  }

  private dropTree(node: Node): void {
    for (const child of [...this.nodes.values()].filter((n) => n.parent === node.id)) this.dropTree(child);
    this.nodes.delete(node.id);
  }

  async trashEmpty(who: Who, driveId: string): Promise<void> {
    const user = this.account(who);
    if (this.role(user, this.nodes.get(this.space(driveId).root) as Node) === null) throw errors.notFound("drive");
    for (const node of this.nodes.values()) if (node.drive === driveId && node.trashed !== null) this.dropTree(node);
    return Promise.resolve();
  }

  async versions(who: Who, itemId: string): Promise<DriveVersion[]> {
    const [user, node] = this.readable(who, itemId);
    if (!this.history(user, node).list) throw errors.historyDenied();
    return Promise.resolve(node.versions.map((v) => ({ id: v.id, item_id: itemId, size: v.data.length, modified_at: v.modified, modified_by: v.by })));
  }

  async restoreVersion(who: Who, itemId: string, versionId: string): Promise<DriveItem> {
    const [user, node] = this.readable(who, itemId);
    if (!this.history(user, node).restore) throw errors.denied("you cannot restore versions of this file");
    const version = node.versions.find((v) => v.id === versionId);
    if (version === undefined) throw errors.notFound("version");
    return this.replaceContent(who, itemId, version.data);
  }

  async search(who: Who, query: { q: string; drive_id: string | null; content: boolean; limit: number }): Promise<DriveSearchHit[]> {
    const user = this.account(who);
    const q = query.q.toLowerCase();
    const hits: DriveSearchHit[] = [];
    for (const node of this.nodes.values()) {
      if (node.parent === null || this.trashedUp(node) || this.role(user, node) === null) continue;
      if (query.drive_id !== null && node.drive !== query.drive_id) continue;
      const text = node.mime?.startsWith("text/") === true ? new TextDecoder().decode(node.data) : "";
      const inName = node.name.toLowerCase().includes(q);
      const at = query.content ? text.toLowerCase().indexOf(q) : -1;
      if (!inName && at < 0) continue;
      hits.push({ item: this.view(user, node), snippet: at < 0 ? null : text.slice(Math.max(0, at - 40), at + q.length + 40) });
      if (hits.length >= query.limit) break;
    }
    return Promise.resolve(hits);
  }

  async group(who: Who, name: string): Promise<EnginePrincipal | null> {
    this.account(who);
    const found = [...this.groups.values()].find((g) => g.name === name);
    return Promise.resolve(found === undefined ? null : { kind: "group", engine_id: found.id, name: found.name, username: null, email: null });
  }

  async user(who: Who, engineUserId: string): Promise<EnginePrincipal | null> {
    this.account(who);
    const found = this.byEngine(engineUserId);
    return Promise.resolve(found === undefined ? null : this.principal(found));
  }

  async appTokens(who: Who): Promise<EngineAppToken[]> {
    const user = this.account(who);
    return Promise.resolve([...this.tokens.values()].filter((t) => t.owner === user.engine).map((t) => t.token));
  }

  async createAppToken(who: Who, expiresInDays: number, label: string | null): Promise<NewEngineAppToken> {
    const user = this.account(who);
    const token: EngineAppToken = {
      id: newId("a"),
      label,
      created_at: now(),
      expires_at: new Date(Date.now() + expiresInDays * 86_400_000).toISOString(),
    };
    this.tokens.set(token.id, { owner: user.engine, token });
    return Promise.resolve({ ...token, token: `secret-${token.id}` });
  }

  async deleteAppToken(who: Who, id: string): Promise<void> {
    const user = this.account(who);
    if (this.tokens.get(id)?.owner !== user.engine) throw errors.notFound("app token");
    this.tokens.delete(id);
    return Promise.resolve();
  }

  private publicNode(token: string, password: string | null, path: string): [Link, Node] {
    if (this.down) throw errors.unavailable();
    const link = [...this.linksById.values()].find((l) => l.token === token);
    if (link === undefined || (link.expires_at !== null && link.expires_at < now())) throw errors.linkExpired();
    if (link.password !== null && link.password !== password) throw errors.passwordRequired();
    let node = this.live(link.item_id);
    // Like the engine: a link to one file is a folder holding just that file.
    if (!node.folder) {
      const parts = path.split("/").filter((p) => p !== "");
      if (parts.length > 1 || (parts.length === 1 && parts[0] !== node.name)) throw errors.notFound("item");
      return [link, node];
    }
    for (const part of path.split("/").filter((p) => p !== "")) {
      const next = this.childrenOf(node.id).find((n) => n.name === part);
      if (next === undefined) throw errors.notFound("item");
      node = next;
    }
    return [link, node];
  }

  async publicListing(token: string, password: string | null, path: string): Promise<PublicListing> {
    const [link, node] = this.publicNode(token, password, path);
    const base = path.replace(/\/+$/u, "");
    if (!node.folder) {
      const entry = { name: node.name, kind: "file" as const, size: this.sizeOf(node), mime_type: node.mime, modified_at: node.modified, path: `/${node.name}` };
      return Promise.resolve({ name: node.name, kind: "file", role: link.role, expires_at: link.expires_at, items: [entry], root: null });
    }
    return Promise.resolve({
      // Like the engine: a link's top folder answers with the token as its name.
      name: base === "" && node.folder ? token : node.name,
      root: { id: node.id, drive_id: node.drive },
      kind: node.folder ? "folder" : "file",
      role: link.role,
      expires_at: link.expires_at,
      items:
        link.role === "upload" || !node.folder
          ? []
          : this.childrenOf(node.id).map((n) => ({
              name: n.name,
              kind: n.folder ? ("folder" as const) : ("file" as const),
              size: this.sizeOf(n),
              mime_type: n.mime,
              modified_at: n.modified,
              path: `${base}/${n.name}`,
            })),
    });
  }

  async publicContent(token: string, password: string | null, path: string, request: ContentRequest): Promise<Response> {
    const [link, node] = this.publicNode(token, password, path);
    if (link.role === "upload") throw errors.denied();
    return Promise.resolve(answer(node.data, node.mime ?? "application/octet-stream", `"${node.id}"`, request));
  }

  async publicUpload(token: string, password: string | null, name: string, body: Uint8Array): Promise<void> {
    const [link, node] = this.publicNode(token, password, "");
    if (link.role === "view" || !node.folder) throw errors.denied();
    if (this.taken(node.id, name)) throw errors.nameTaken(name);
    const file = this.node(`${node.drive}!${newId("n")}`, node.drive, node.id, name, false, "Public link");
    file.data = body;
    this.nodes.set(file.id, file);
    return Promise.resolve();
  }

  async handOver(leaver: Who, receiver: EnginePrincipal, folderName: string): Promise<HandedOver> {
    const user = this.account(leaver);
    const space = this.space(user.personal);
    let name = folderName;
    for (let n = 2; this.taken(space.root, name); n += 1) name = `${folderName} (${n})`;
    const folder = await this.createFolder(leaver, space.root, name);
    for (const child of this.childrenOf(space.root)) {
      if (child.id !== folder.id) await this.move(leaver, child.id, { parent_id: folder.id });
    }
    await this.share(leaver, folder.id, receiver, "editor", null);
    return { drive_id: space.id, folder_id: folder.id, folder_name: name };
  }
}

function rank(current: MemberRole | null, next: ShareRole): MemberRole {
  if (current === "manager") return current;
  if (current === "editor" || next === "editor") return "editor";
  return "viewer";
}

/** A byte answer with one optional `bytes=a-b` range, as the engine sends it. */
export function answer(data: Uint8Array, type: string, etag: string, request: ContentRequest): Response {
  if (request.ifNoneMatch !== null && request.ifNoneMatch !== undefined && request.ifNoneMatch === etag) {
    return new Response(null, { status: 304, headers: { etag } });
  }
  const headers: Record<string, string> = { "content-type": type, etag, "accept-ranges": "bytes" };
  const range = request.range ?? null;
  if (range !== null) {
    const match = /^bytes=(\d*)-(\d*)$/u.exec(range);
    if (match !== null) {
      const size = data.length;
      let start = match[1] === "" ? size - Number(match[2]) : Number(match[1]);
      let end = match[1] === "" || match[2] === "" ? size - 1 : Number(match[2]);
      start = Math.max(0, start);
      end = Math.min(end, size - 1);
      if (start > end || start >= size) {
        return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
      }
      return new Response(data.slice(start, end + 1), {
        status: 206,
        headers: { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": String(end - start + 1) },
      });
    }
  }
  return new Response(data, { headers: { ...headers, "content-length": String(data.length) } });
}
