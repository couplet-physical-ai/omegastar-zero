// Sharing routes for the in-memory Docs server (tests only): page and space access lists with the lockout and
// no-admin rules of API.md §4–§5, access requests, and a richer people/groups directory. Writes keep their bodies.

import { ConnectError } from "../../host/connect";
import { fakeId, type FakeDocsServer } from "../../data/fake";
import { LEVELS, type AccessRequest, type Grant, type GrantIn, type Level, type PageAccess, type PersonRef, type Principal, type PrincipalKind, type SpaceAccess } from "../../data/types";

const person = (email: string, label: string, title: string): Principal => ({ principal: `person:${email}`, kind: "person", value: email, label, sublabel: `${email} · ${title}`, avatar_url: null });
const group = (kind: "department" | "team" | "role", value: string, n: number): Principal => ({ principal: `${kind}:${value.trim().toLowerCase()}`, kind, value, label: value, member_count: n });

export const DIRECTORY: Principal[] = [
  { principal: "everyone", kind: "everyone", value: null, label: "Everyone in your organization", member_count: 214 },
  person("ada@example.com", "Ada Lovelace", "Software Engineer"),
  person("grace@example.com", "Grace Hopper", "Engineering Manager"),
  person("katherine@example.com", "Katherine Johnson", "Controls Engineer"),
  person("alan@example.com", "Alan Turing", "Research"),
  group("department", "Software", 12),
  group("department", "Hardware", 9),
  group("department", "Operations", 21),
  group("team", "Controls", 5),
  group("team", "Platform", 7),
  group("role", "Role: Software Engineer", 8),
  group("role", "Engineering Manager", 4),
];

export interface ShareFake {
  /** My principal keys for the access checks (as GET /me would list them). */
  mine: string[];
  superAdmin: boolean;
  directory: Principal[];
  spaceAcl: Map<string, GrantIn[]>;
  /** Own lists of restricted pages. */
  pageAcl: Map<string, GrantIn[]>;
  requests: AccessRequest[];
  /** Keys the server refuses in a grant body (422 docs_unknown_principals: set aside, gone from the directory). */
  refuses: Set<string>;
  /** Every write with its body ("PUT /pages/<id>/access"). */
  writes: { call: string; body: Record<string, unknown>; ifMatch?: string }[];
  restrict(pageId: string, grants: GrantIn[]): void;
  setSpace(key: string, grants: GrantIn[]): void;
  addRequest(pageId: string, who: PersonRef, level: Level, message?: string): AccessRequest;
  /** Someone else changed this list ("page:<id>" / "space:<key>"): the version moves on. */
  bump(key: string): void;
}

const rank = (l: Level | null | undefined) => (l ? LEVELS.indexOf(l) : -1);
const top = (ls: (Level | null)[]): Level | null => ls.reduce<Level | null>((m, l) => (rank(l) > rank(m) ? l : m), null);
const fail = (status: number, code: string, message: string, hint: string) => new ConnectError({ status, code, message, hint });
const notFound = () => fail(404, "not_found", "Not found", "");
const LOCKOUT = () => fail(409, "docs_acl_lockout", "This change would remove your own admin access", "Keep yourself as an admin or ask another admin.");
const PRIVATE = () => fail(409, "docs_personal_space_private", "Personal spaces are yours alone", "Share it from a team space.");

export function installShareRoutes(s: FakeDocsServer): ShareFake {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const me = (k: string) => `person:${k}`;
  const f: ShareFake = {
    mine: ["everyone", me(s.me.email), "department:software", "team:platform", "role:role: software engineer"],
    superAdmin: false,
    directory: DIRECTORY.map((p) => ({ ...p })),
    spaceAcl: new Map(),
    pageAcl: new Map(),
    requests: [],
    bump: () => {},
    refuses: new Set(),
    writes: [],
    restrict: (id, grants) => (f.pageAcl.set(id, grants), (s.pages.get(id)!.meta.restricted = true)),
    setSpace: (key, grants) => void f.spaceAcl.set(key, grants),
    addRequest: (pageId, who, level, message) => {
      const p = s.stored(pageId).meta;
      const r: AccessRequest = { id: fakeId(), page: { id: p.id, title: p.title, icon: p.icon, space_key: p.space_key }, space: s.spaceRef(p.space_key), person: who, level, message: message ?? null, status: "pending", created_at: new Date().toISOString() };
      f.requests.push(r);
      return r;
    },
  };

  const levelIn = (acl: GrantIn[]) => top(acl.filter((g) => f.mine.includes(g.principal)).map((g) => g.level));
  // A new space's default list (API.md §2), shaped so my level matches the fixture's.
  const spaceList = (key: string): GrantIn[] => {
    if (!f.spaceAcl.has(key)) {
      const lvl = s.space(key).my_level;
      const grace = { principal: "person:grace@example.com", level: "admin" as Level };
      const base: Record<string, GrantIn[]> = {
        admin: [{ principal: "everyone", level: "view" }, { principal: me(s.me.email), level: "admin" }, { principal: "department:software", level: "edit" }],
        edit: [{ principal: "everyone", level: "view" }, grace, { principal: "department:software", level: "edit" }],
        comment: [{ principal: "everyone", level: "comment" }, grace],
        view: [{ principal: "everyone", level: "view" }, grace],
      };
      f.spaceAcl.set(key, (lvl ? base[lvl] : [grace])!);
    }
    return f.spaceAcl.get(key)!;
  };
  const spaceLevel = (key: string) => (f.superAdmin ? "admin" : levelIn(spaceList(key)));
  const isSpaceAdmin = (key: string) => spaceLevel(key) === "admin";

  /** Where a page's list comes from, skipping its own when `self` is false. */
  function source(id: string, self = true): { kind: "space" | "page"; page: string | null; acl: GrantIn[] } {
    const m = s.stored(id).meta;
    if (self && f.pageAcl.has(id)) return { kind: "page", page: id, acl: f.pageAcl.get(id)! };
    for (let up = m.parent_id; up; up = s.pages.get(up)?.meta.parent_id ?? null) if (f.pageAcl.has(up)) return { kind: "page", page: up, acl: f.pageAcl.get(up)! };
    return { kind: "space", page: null, acl: spaceList(m.space_key) };
  }
  const pageLevel = (id: string, acl = source(id).acl) => {
    const key = s.stored(id).meta.space_key;
    return f.superAdmin || isSpaceAdmin(key) ? "admin" : levelIn(acl);
  };

  const grantOut = (g: GrantIn): Grant => {
    const p = f.directory.find((x) => x.principal === g.principal);
    const kind = (p?.kind ?? (g.principal === "everyone" ? "everyone" : g.principal.split(":")[0])) as PrincipalKind;
    // Since API.md §1 (2026-11-14) id-keyed rows carry no value: the person's email rides on their PersonRef only.
    const value = p ? (p.value ?? null) : g.principal.slice(g.principal.indexOf(":") + 1);
    const label = p?.label ?? value ?? "";
    const email = p?.value ?? p?.sublabel?.split(" · ")[0] ?? value ?? "";
    const pr = kind === "person" ? { id: p?.id ?? fakeId(), email, name: label, avatar_url: null } : null;
    return { principal: g.principal, kind, value, label, level: g.level, person: pr, agent: null, member_count: p?.member_count ?? null, ...(p?.gone ? { gone: true } : {}) };
  };

  const pageAccess = (id: string): PageAccess => {
    const m = s.stored(id).meta;
    const my = pageLevel(id);
    if (!my) throw notFound();
    const own = f.pageAcl.has(id);
    const eff = source(id);
    const from = own ? source(id, false) : eff;
    const ref = from.page ? s.stored(from.page).meta : null;
    return {
      restricted: own,
      inherits_from: { kind: from.kind, page: ref ? { id: ref.id, title: ref.title, icon: ref.icon, space_key: ref.space_key } : null, space: s.spaceRef(m.space_key) },
      grants: eff.acl.map(grantOut),
      space_admins: spaceList(m.space_key).filter((g) => g.level === "admin").map(grantOut),
      my_level: my,
      can_manage: my === "admin",
    };
  };
  const spaceAccess = (key: string): SpaceAccess => {
    const my = spaceLevel(key);
    return { grants: spaceList(key).map(grantOut), my_level: my, can_manage: my === "admin" };
  };

  const id = "([0-9a-f-]{36})";
  const key = "([A-Z][A-Z0-9]{1,15}|~[a-z0-9._-]+)";
  // The change asked for; the version it was made against goes to `ifMatch` (absent: none was sent).
  const record = (call: string, { if_match, ...body }: Record<string, unknown>) => f.writes.push({ call, body: structuredClone(body), ...(if_match ? { ifMatch: String(if_match) } : {}) });
  const grantsOf = (b: Record<string, unknown>): GrantIn[] => {
    const gs = Array.isArray(b.grants) ? (b.grants as GrantIn[]) : [];
    // oxlint-disable-next-line unicorn/no-array-sort -- sorts an array this code owns, as in the Folio source
    const bad = gs.map((g) => g.principal).filter((k) => f.refuses.has(k)).sort();
    if (bad.length) throw new ConnectError({ status: 422, code: "docs_unknown_principals", message: "Unknown principals", hint: "Pick them again from GET /principals.", body: { error: { code: "docs_unknown_principals", principals: bad } } });
    if (gs.some((g) => typeof g.principal !== "string" || !g.principal || !LEVELS.includes(g.level))) throw fail(400, "bad_request", "A grant needs a principal and a level", "Use a key from GET /principals.");
    return gs.map((g) => ({ principal: g.principal, level: g.level }));
  };
  // A personal space is its owner's alone: a list naming anyone else is refused, as the server does.
  const onlyOwner = (space: string, gs: GrantIn[]) => {
    if (space.startsWith("~") && gs.some((g) => !g.principal.startsWith("person:") || !f.mine.includes(g.principal))) throw PRIVATE();
  };
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const mustAdmin = (lvl: Level | null) => {
    if (!lvl) throw notFound();
    if (lvl !== "admin") throw fail(403, "docs_level_required", "Changing access needs admin", "Ask an admin of this page.");
  };

  // Versions of each list (etag / if_match): a PUT naming an older one is refused, like the server.
  const versions = new Map<string, number>();
  const etagOf = (k: string) => `"v${versions.get(k) ?? 1}"`;
  // Checked first; the version moves only when the write lands (a refused one, e.g. a lockout, leaves it).
  const checkVersion = (k: string, b: Record<string, unknown>) => {
    if (typeof b.if_match === "string" && b.if_match !== etagOf(k)) throw fail(409, "docs_access_stale", "The access list changed since you loaded it", "Reload it and make your change again.");
  };
  f.bump = (k) => void versions.set(k, (versions.get(k) ?? 1) + 1);

  s.on("GET", new RegExp(`^/pages/${id}/access$`), (m) => ({ ...pageAccess(m[1]!), etag: etagOf(`page:${m[1]}`) }));
  s.on("PUT", new RegExp(`^/pages/${id}/access$`), (m, b) => {
    mustAdmin(pageLevel(m[1]!));
    checkVersion(`page:${m[1]}`, b);
    const meta = s.stored(m[1]!).meta;
    const before = JSON.stringify([meta.restricted, f.pageAcl.get(m[1]!) ?? null]);
    const own = b.restricted === true ? grantsOf(b) : null;
    onlyOwner(meta.space_key, own ?? []);
    const after = pageLevel(m[1]!, own ?? source(m[1]!, false).acl);
    if (after !== "admin" && !b.force) throw LOCKOUT();
    if (own) f.pageAcl.set(m[1]!, own);
    else f.pageAcl.delete(m[1]!);
    meta.restricted = !!own;
    // Like the server's content etag: a write that changes nothing keeps the version.
    if (JSON.stringify([meta.restricted, f.pageAcl.get(m[1]!) ?? null]) !== before) f.bump(`page:${m[1]}`);
    record(`PUT /pages/${m[1]}/access`, b);
    s.emit("tree", { space_id: s.space(meta.space_key).id, space_key: meta.space_key, page_id: m[1], op: "access", tree_rev: 9 });
    return { ...pageAccess(m[1]!), etag: etagOf(`page:${m[1]}`) };
  });

  s.on("GET", new RegExp(`^/spaces/${key}/access$`), (m) => ({ ...spaceAccess(m[1]!), etag: etagOf(`space:${m[1]}`) }));
  s.on("PUT", new RegExp(`^/spaces/${key}/access$`), (m, b) => {
    mustAdmin(spaceLevel(m[1]!));
    checkVersion(`space:${m[1]}`, b);
    const gs = grantsOf(b);
    onlyOwner(m[1]!, gs);
    const before = JSON.stringify(f.spaceAcl.get(m[1]!) ?? null);
    if (!gs.some((g) => g.level === "admin")) throw fail(409, "docs_acl_no_admin", "A space needs at least one admin", "Keep at least one admin on the space.");
    if (!f.superAdmin && levelIn(gs) !== "admin" && !b.force) throw LOCKOUT();
    f.spaceAcl.set(m[1]!, gs);
    s.space(m[1]!).my_level = spaceLevel(m[1]!);
    if (JSON.stringify(f.spaceAcl.get(m[1]!) ?? null) !== before) f.bump(`space:${m[1]}`);
    record(`PUT /spaces/${m[1]}/access`, b);
    return { ...spaceAccess(m[1]!), etag: etagOf(`space:${m[1]}`) };
  });

  s.on("POST", new RegExp(`^/pages/${id}/access-requests$`), (m, b) => {
    record(`POST /pages/${m[1]}/access-requests`, b);
    if (s.pages.has(m[1]!)) f.addRequest(m[1]!, s.me, (b.level as Level) ?? "view", typeof b.message === "string" ? b.message : undefined);
    return { requested: true };
  });
  s.on("DELETE", new RegExp(`^/pages/${id}/access-requests$`), (m) => {
    record(`DELETE /pages/${m[1]}/access-requests`, {});
    f.requests = f.requests.filter((r) => !(r.page?.id === m[1] && r.person.id === s.me.id && r.status === "pending"));
    return null;
  });
  const scopeOf = (r: AccessRequest): AccessRequest["grant_scope"] => {
    if (!r.page) return { kind: "space", page: null, space: r.space };
    const from = source(r.page.id);
    if (from.kind === "space") return { kind: "space", page: null, space: r.space };
    const p = s.stored(from.page!).meta;
    return { kind: from.page === r.page.id ? "page" : "ancestor", page: { id: p.id, title: p.title, icon: p.icon, space_key: p.space_key }, space: r.space };
  };
  s.on("GET", /^\/access-requests$/, (_m, _b, q) => {
    const all = q.get("status") === "all";
    const items = f.requests.filter((r) => (!r.page || pageLevel(r.page.id) === "admin") && (all || r.status === "pending"));
    // oxlint-disable-next-line unicorn/no-array-reverse -- reverses an array this code owns, as in the Folio source
    return { items: items.map((r) => ({ ...r, grant_scope: scopeOf(r) })).reverse(), next_cursor: null };
  });
  s.on("POST", new RegExp(`^/access-requests/${id}/(grant|deny)$`), (m, b) => {
    const r = f.requests.find((x) => x.id === m[1]);
    if (!r?.page) throw notFound();
    mustAdmin(pageLevel(r.page.id));
    record(`POST /access-requests/${m[1]}/${m[2]}`, b);
    if (m[2] === "deny") return Object.assign(r, { status: "denied" });
    const level = (b.level as Level) ?? r.level;
    // "This page only" on an inheriting page: the page gets its own list, the inherited one plus the person.
    if (b.scope === "page" && source(r.page.id).page !== r.page.id) f.restrict(r.page.id, source(r.page.id).acl.map((g) => ({ ...g })));
    const acl = source(r.page.id).acl;
    const who = `person:${r.person.email.toLowerCase()}`;
    const at = acl.findIndex((g) => g.principal === who);
    if (at >= 0) acl[at] = { principal: who, level };
    else acl.push({ principal: who, level });
    return Object.assign(r, { status: "granted", level });
  });

  s.on("GET", /^\/principals$/, (_m, _b, q) => {
    const w = (q.get("q") ?? "").trim().toLowerCase();
    const kinds = (q.get("kinds") ?? "person,department,team,role").split(",");
    const limit = Math.min(50, Number(q.get("limit") ?? 20));
    const hit = (p: Principal) => !w || [p.label, p.sublabel ?? "", p.value ?? ""].some((x) => x.toLowerCase().includes(w));
    return { items: f.directory.filter((p) => (p.kind === "everyone" || kinds.includes(p.kind)) && hit(p)).slice(0, limit) };
  });

  return f;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
