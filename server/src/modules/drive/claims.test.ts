// Drive behaviour the release notes promise: refused until installed, folders as zip,
// shares with a team or a department tell each member, and files in mentions.search.
// A fake engine and a fake Keycloak on 127.0.0.1 stand in for the real ones,
// as in drive.test.ts and delete.test.ts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ContentDisposition } from "@remix-run/headers";
import { unzipSync, zipSync } from "fflate";

import { Actor, type AppState, type Authenticator, Config, Secret } from "../../core/index.ts";
import { moduleApp, TempDb, testState } from "../../core/testing.ts";
import { register as registerMention } from "../mentions/hooks.ts";
import { spec as mentionsSpec } from "../mentions/index.ts";
import { spec as notifySpec } from "../notify/index.ts";
import { spec as peopleSpec } from "../people/index.ts";
import { setConnector } from "./context.ts";
import { connect } from "./engine.ts";
import { FakeEngine } from "./fake-engine.ts";
import { spec } from "./index.ts";
import { MENTIONS } from "./mention.ts";
import { OpenCloud } from "./opencloud.ts";

const ADA = "01a2911e-4000-7000-8000-00000000000a";
const BEN = "01a2911e-4000-7000-8000-00000000000b";
const DEE = "01a2911e-4000-7000-8000-00000000000d";
const FAY = "01a2911e-4000-7000-8000-00000000000f";
const GUS = "01a2911e-4000-7000-8000-000000000010";
const TEAM = "01a2911e-4000-7000-8000-000000000100";
const DEPARTMENT = "01a2911e-4000-7000-8000-000000000200";
const MEMBER = ["drive:read", "drive:write", "drive:share_public", "notify:read"];
const PEOPLE: Record<string, { name: string; groups: string[] }> = {
  [ADA]: { name: "Ada Example", groups: ["Design Team"] },
  [BEN]: { name: "Ben Example", groups: ["Design Team"] },
  [DEE]: { name: "Dee Example", groups: ["Design Team"] },
  [FAY]: { name: "Fay Example", groups: ["Sales Department"] },
  [GUS]: { name: "Gus Example", groups: ["Sales Department"] },
};
/** The members the fake Keycloak lists per group: the team holds the sharer too. */
const MEMBERS: Record<string, string[]> = { [TEAM]: [ADA, BEN, DEE], [DEPARTMENT]: [FAY, GUS] };

const byHeader: Authenticator = (_state, headers) => {
  const who = headers.get("x-as");
  if (who === null || PEOPLE[who] === undefined) return Promise.resolve(Actor.anonymous());
  return Promise.resolve(Actor.user({ id: who, email: `${who}@example.com`, roles: MEMBER }));
};

/** A fake Keycloak with what listing a group's members asks of it. */
function fakeKeycloak(): { url: string; stop: () => void } {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const path = new URL(request.url).pathname;
      if (request.method === "POST" && path.endsWith("/protocol/openid-connect/token")) return Response.json({ access_token: "t", expires_in: 3600 });
      const group = /\/admin\/realms\/omz\/groups\/([^/]+)\/members$/u.exec(path);
      if (request.method === "GET" && group) return Response.json((MEMBERS[group[1] ?? ""] ?? []).map((id) => ({ id, enabled: true })));
      return Response.json([], { status: request.method === "GET" ? 200 : 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/kc`, stop: () => void server.stop(true) };
}

const FOLDER = "s$p!folder1";

/** A stand-in OpenCloud that knows one folder and answers its archive with `archive`. */
function standInEngine(archive: Uint8Array): { base: string; asked: string[]; stop: () => void } {
  const asked: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const url = new URL(request.url);
      const path = decodeURIComponent(url.pathname);
      asked.push(`${request.method} ${path}${url.search === "" ? "" : decodeURIComponent(url.search)}`);
      if (request.method === "PROPFIND" && path === `/dav/spaces/${FOLDER}`) {
        const body =
          '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:response>' +
          `<d:href>/dav/spaces/${encodeURIComponent(FOLDER)}</d:href><d:propstat><d:prop><oc:fileid>${FOLDER}</oc:fileid>` +
          "<oc:name>Plans</oc:name><d:resourcetype><d:collection/></d:resourcetype><oc:permissions>RDNVW</oc:permissions>" +
          "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>";
        return new Response(body, { status: 207, headers: { "content-type": "application/xml" } });
      }
      if (request.method === "GET" && path === "/archiver" && url.searchParams.get("id") === FOLDER) {
        return new Response(archive, { headers: { "content-type": "application/zip", "content-length": String(archive.length) } });
      }
      return new Response("", { status: 404 });
    },
  });
  return { base: `http://127.0.0.1:${server.port}`, asked, stop: () => void server.stop(true) };
}

const skip = process.env["OMZ_TEST_DATABASE_URL"] === undefined;
let temp: TempDb | null;
let state: AppState;
let engine: FakeEngine;
let app: ReturnType<typeof moduleApp>;
let keycloak: ReturnType<typeof fakeKeycloak>;

async function ask(as: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: any; res: Response }> {
  const init: RequestInit & { headers: Record<string, string> } = { method, headers: { "x-as": as } };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers["content-type"] = "application/json";
  }
  const res = await app.request(path, init);
  const text = await res.clone().text();
  let json: any = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, res };
}

async function upload(as: string, name: string, bytes: string): Promise<any> {
  const body = new FormData();
  body.append("file", new Blob([bytes]));
  body.append("name", name);
  const made = await ask(as, "POST", "/api/v1/drive/files", body);
  expect(made.status).toBe(201);
  return made.json;
}

/** The share notices in the inbox, counted per person. */
async function shareNotices(): Promise<Record<string, number>> {
  const rows = await state
    .db()
    .sql.unsafe<{ person_id: string; n: string }[]>(
      "SELECT person_id::text AS person_id, count(*)::text AS n FROM omz.notify_inbox WHERE data->>'event' = 'drive.share' GROUP BY person_id",
    );
  return Object.fromEntries(rows.map((row) => [row.person_id, Number(row.n)]));
}

const enc = encodeURIComponent;

describe.skipIf(skip)("drive release-note claims", () => {
  beforeAll(async () => {
    temp = await TempDb.create();
    if (temp === null) throw new Error("OMZ_TEST_DATABASE_URL is not set");
    keycloak = fakeKeycloak();
    const config = Config.default();
    config.keycloak = { url: keycloak.url, adminUser: "test-admin", adminPassword: new Secret("test-password") };
    state = testState([peopleSpec(), notifySpec(), mentionsSpec(), spec()], { config, authenticator: byHeader });
    await state.attachDb(await temp.connect());
    engine = new FakeEngine();
    for (const [id, person] of Object.entries(PEOPLE)) {
      await state.db().sql.unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)", [id, `${id}@example.com`, person.name]);
      engine.names.set(id, { name: person.name, email: null, groups: person.groups });
    }
    await state.db().sql.unsafe("INSERT INTO omz.people_teams (id, name) VALUES ($1, 'Design Team')", [TEAM]);
    await state.db().sql.unsafe("INSERT INTO omz.people_departments (id, name) VALUES ($1, 'Sales Department')", [DEPARTMENT]);
    setConnector(() => Promise.resolve(engine));
    app = moduleApp(state, [mentionsSpec(), spec()]);
  });

  afterAll(async () => {
    setConnector(null);
    keycloak?.stop();
    await state?.db().close();
    await temp?.drop();
    temp = null;
  });

  test("until an admin installs Drive, reading and writing answer 404 drive_not_installed", async () => {
    // The connector the server installs at start, over a database where Drive was never installed.
    setConnector((s) => connect(s));
    try {
      const drives = await ask(ADA, "GET", "/api/v1/drive/drives");
      expect([drives.status, drives.json.error.code]).toEqual([404, "drive_not_installed"]);
      const folder = await ask(ADA, "POST", "/api/v1/drive/folders", { name: "Reports" });
      expect([folder.status, folder.json.error.code]).toEqual([404, "drive_not_installed"]);
    } finally {
      setConnector(() => Promise.resolve(engine));
    }
  });

  test("a folder downloads as a zip named after it, with the engine's archive passed through", async () => {
    const files = { "Plans/a.txt": new TextEncoder().encode("first file"), "Plans/inner/b.txt": new TextEncoder().encode("second file") };
    const archive = zipSync(files);
    const opencloud = standInEngine(archive);
    setConnector(() => Promise.resolve(new OpenCloud({ base: opencloud.base, tokens: { authorization: () => Promise.resolve("Bearer stand-in"), forget: () => {} } })));
    try {
      const got = await ask(ADA, "GET", `/api/v1/drive/items/${enc(FOLDER)}/content`);
      expect(got.status).toBe(200);
      expect(got.res.headers.get("content-type")).toBe("application/zip");
      expect(new ContentDisposition(got.res.headers.get("content-disposition") ?? "").preferredFilename).toBe("Plans.zip");
      const entries = unzipSync(new Uint8Array(await got.res.arrayBuffer()));
      expect(Object.keys(entries).toSorted()).toEqual(["Plans/a.txt", "Plans/inner/b.txt"]);
      expect(new TextDecoder().decode(entries["Plans/a.txt"])).toBe("first file");
      expect(new TextDecoder().decode(entries["Plans/inner/b.txt"])).toBe("second file");
      expect(opencloud.asked).toContain(`GET /archiver?id=${FOLDER}`);
    } finally {
      setConnector(() => Promise.resolve(engine));
      opencloud.stop();
    }
  });

  test("sharing with a team or a department tells each member once and never the sharer", async () => {
    // Drive learns a group when one of its members first opens Drive.
    for (const who of [BEN, FAY]) expect((await ask(who, "GET", "/api/v1/drive/drives")).status).toBe(200);
    const folder = await ask(ADA, "POST", "/api/v1/drive/folders", { name: "Team plans" });
    expect(folder.status).toBe(201);
    const toTeam = await ask(ADA, "POST", `/api/v1/drive/items/${enc(folder.json.id)}/shares`, { group_id: TEAM, role: "viewer" });
    expect([toTeam.status, toTeam.json.target.kind, toTeam.json.target.id]).toEqual([201, "group", TEAM]);
    expect(await shareNotices()).toEqual({ [BEN]: 1, [DEE]: 1 });
    const toDepartment = await ask(ADA, "POST", `/api/v1/drive/items/${enc(folder.json.id)}/shares`, { group_id: DEPARTMENT, role: "editor" });
    expect([toDepartment.status, toDepartment.json.target.kind, toDepartment.json.target.id]).toEqual([201, "group", DEPARTMENT]);
    expect(await shareNotices()).toEqual({ [BEN]: 1, [DEE]: 1, [FAY]: 1, [GUS]: 1 });
  });

  test("mentions.search finds a file the caller can read, as kind file, and not one they cannot", async () => {
    registerMention(MENTIONS);
    const mine = await upload(BEN, "budget-forecast.txt", "numbers");
    await upload(GUS, "budget-private.txt", "secret numbers");
    const found = await ask(BEN, "GET", "/api/v1/mentions/search?q=budget&kinds=file");
    expect(found.status).toBe(200);
    expect(found.json.items.map((hit: any) => [hit.kind, hit.label, hit.url])).toEqual([["file", "budget-forecast.txt", `/drive/items/${enc(mine.id)}`]]);
    expect(found.json.items[0].markup).toBe(`@[budget-forecast.txt](file:${found.json.items[0].id})`);
  });
});
