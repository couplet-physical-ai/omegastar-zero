import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { HttpClient } from "../../core/index.ts";
import { ADMIN_ROLE, bootstrap, BootstrapError, ensureOwnerFields, type Fetcher, keyWorks, OWNER_LABEL, removeSeedRecords, SCHEMA_BUSY } from "./bootstrap.ts";
import { OWNER_FIELD } from "./engine.ts";
import { FakeTwenty, ROLE_ID } from "./fake-twenty.ts";

const EMAIL = "crm@omz.invalid";
const PASSWORD = "a-long-generated-password-for-tests";
const NOW = new Date("2026-12-20T06:00:00.000Z");

let twenty: FakeTwenty;
let base: string;
const http = new HttpClient();

beforeEach(() => {
  twenty = new FakeTwenty();
  base = `http://${twenty.start()}`;
});

afterEach(async () => {
  await twenty.stop();
});

const run = (password = PASSWORD) => bootstrap({ base, origin: "http://omz-crm:3000/", email: EMAIL, password, http, now: NOW });

describe("bootstrap", () => {
  test("a fresh engine gets the workspace and an admin API key", async () => {
    const made = await run();
    expect(twenty.ops().filter((op) => !op.startsWith("GET ") && !op.startsWith("DELETE "))).toEqual([
      "signUp",
      "signUpInNewWorkspace",
      "getAuthTokensFromLoginToken",
      "currentWorkspace",
      "activateWorkspace",
      "getApiKeyRoles",
      "createApiKey",
      "generateApiKeyToken",
    ]);
    expect(twenty.workspace).toEqual({ id: made.workspaceId, status: "ACTIVE" });
    expect(twenty.tokens.has(made.apiKey)).toBe(true);
    const key = twenty.keys.get(made.apiKeyId);
    expect(key?.roleId).toBe(ROLE_ID);
    expect(key?.expiresAt).toBe("2126-12-20T06:00:00.000Z");
    expect(ADMIN_ROLE).toBe("Admin");
    expect(await keyWorks(http, base, made.apiKey)).toBe(true);
    // Every call after the sign-in token carries the workspace token, never the API key.
    const graph = twenty.calls.filter((call) => !call.op.includes("/rest/"));
    for (const call of graph.slice(3)) expect(call.token).toMatch(/^access-/u);
    expect(graph.slice(0, 1).every((call) => call.token === null)).toBe(true);
  });

  test("a second run signs in to the kept workspace and makes a new key without activating again", async () => {
    const first = await run();
    twenty.calls.length = 0;
    const second = await run();
    expect(second.workspaceId).toBe(first.workspaceId);
    expect(second.apiKey).not.toBe(first.apiKey);
    const ops = twenty.ops();
    expect(ops.slice(0, 3)).toEqual(["signUp", "signIn", "getAuthTokensFromLoginToken"]);
    expect(ops).not.toContain("signUpInNewWorkspace");
    expect(ops).not.toContain("activateWorkspace");
    expect(await keyWorks(http, base, second.apiKey)).toBe(true);
  });

  test("a sign-in that finds no workspace token falls back to the login token from the credentials", async () => {
    await run();
    twenty.calls.length = 0;
    // Twenty lists the workspace without a login token: the new workspace is refused, the credentials sign in.
    const answer = await bootstrap({
      base,
      origin: "http://omz-crm:3000/",
      email: EMAIL,
      password: PASSWORD,
      now: NOW,
      http: {
        fetch: async (url, init) => {
          const response = await http.fetch(url, init);
          if (typeof init?.body !== "string" || !init.body.includes("OmzSignIn")) return response;
          const body = (await response.json()) as { data: { signIn: { availableWorkspaces: { availableWorkspacesForSignIn: unknown[] } } } };
          body.data.signIn.availableWorkspaces.availableWorkspacesForSignIn = [];
          return Response.json(body);
        },
      },
    });
    expect(twenty.ops().slice(0, 4)).toEqual(["signUp", "signIn", "signUpInNewWorkspace", "getLoginTokenFromCredentials"]);
    expect(await keyWorks(http, base, answer.apiKey)).toBe(true);
  });

  test("a wrong kept password stops at the sign-in with Twenty's code and no secret in the message", async () => {
    await run();
    const error = await run("not-the-password").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BootstrapError);
    const refused = error as BootstrapError;
    expect(refused.step).toBe("the sign-in");
    expect(refused.status).toBe(200);
    expect(refused.code).toBe("FORBIDDEN_EXCEPTION");
    expect(refused.message.includes("not-the-password")).toBe(false);
  });

  test("a password outside Twenty's 8 to 50 characters stops at the sign-up with its code, no sign-in tried", async () => {
    const error = (await run("0123456789abcdef".repeat(4)).catch((caught: unknown) => caught)) as BootstrapError;
    expect(error).toBeInstanceOf(BootstrapError);
    expect(error.step).toBe("the sign-up");
    expect(error.code).toBe("BAD_USER_INPUT");
    expect(error.subCode).toBe("INVALID_INPUT");
    expect(twenty.ops()).toEqual(["signUp"]);
  });

  test("a step Twenty refuses names the step and carries no token", async () => {
    twenty.failOn = "generateApiKeyToken";
    const error = (await run().catch((caught: unknown) => caught)) as BootstrapError;
    expect(error).toBeInstanceOf(BootstrapError);
    expect(error.step).toBe("the API key token");
    expect(error.code).toBe("INTERNAL_SERVER_ERROR");
    for (const token of [...twenty.access, ...twenty.agnostic.keys()]) expect(error.message.includes(token)).toBe(false);
    expect(error.message.includes(PASSWORD)).toBe(false);
  });

  test("an engine that does not answer is status 0", async () => {
    await twenty.stop();
    const error = (await run().catch((caught: unknown) => caught)) as BootstrapError;
    expect(error).toBeInstanceOf(BootstrapError);
    expect(error.status).toBe(0);
    expect(error.step).toBe("the sign-up");
  });

  test("keyWorks refuses a key Twenty does not know and an engine that is gone", async () => {
    expect(await keyWorks(http, base, "key-unknown")).toBe(false);
    await twenty.stop();
    expect(await keyWorks(http, base, "key-unknown")).toBe(false);
  });

  test("removeSeedRecords after a bootstrap leaves no record Twenty made itself", async () => {
    const made = await run();
    expect(await removeSeedRecords(http, base, made.apiKey)).toBe(6);
    expect([...twenty.records.values()].flat()).toEqual([]);
  });
});

/** The ids among `ids` whose source (same position in `sources`) is `source`. */
const made = (ids: string[], sources: string[], source: string) => ids.filter((_, at) => sources[at] === source);
/** The error a run stopped with, or null when it finished. */
const stopped = (running: Promise<number>) =>
  running.then(() => null).catch((caught: unknown) => caught as BootstrapError);
/** Twenty's REST, except that every DELETE answers `status`. */
const answering = (status: number): Fetcher => ({
  fetch: (url, init) =>
    init?.method === "DELETE" ? Promise.resolve(Response.json({}, { status })) : http.fetch(url, init),
});

describe("removeSeedRecords", () => {
  const KEY = "key-seed";
  let sent: { method: string; url: URL }[];
  let logged: Fetcher;

  beforeEach(() => {
    twenty.tokens.add(KEY);
    twenty.pageSize = 3;
    sent = [];
    logged = {
      fetch: (url, init) => {
        sent.push({ method: init?.method ?? "GET", url: new URL(url) });
        return http.fetch(url, init);
      },
    };
  });

  const deletes = () => sent.filter((one) => one.method === "DELETE").map((one) => one.url.pathname);
  const lists = (kind: string) =>
    sent
      .filter((one) => one.method === "GET" && one.url.pathname === `/rest/${kind}`)
      .map((one) => one.url.searchParams);

  test("deletes exactly the SYSTEM records, links first, and keeps what the API made", async () => {
    const companySources = ["SYSTEM", "API", "SYSTEM", "SYSTEM", "API", "SYSTEM"];
    const personSources = ["SYSTEM", "API", "SYSTEM"];
    const dealSources = ["SYSTEM", "SYSTEM", "API"];
    const companies = companySources.map((source) => twenty.add("companies", source));
    const people = personSources.map((source) => twenty.add("people", source));
    const deals = dealSources.map((source) => twenty.add("opportunities", source));
    const notes = [twenty.add("notes")];
    const links = [twenty.add("noteTargets")];

    expect(await removeSeedRecords(logged, base, KEY)).toBe(8);

    // Companies span two pages, the cursor of the first asks for the second; the other kinds fit on one.
    expect(lists("companies").map((query) => [query.get("limit"), query.get("starting_after")])).toEqual([
      ["200", null],
      ["200", companies[2] ?? ""],
    ]);
    for (const kind of ["noteTargets", "notes", "opportunities", "people"]) expect(lists(kind)).toHaveLength(1);
    expect(deletes()).toEqual([
      ...made(deals, dealSources, "SYSTEM").map((id) => `/rest/opportunities/${id}`),
      ...made(people, personSources, "SYSTEM").map((id) => `/rest/people/${id}`),
      ...made(companies, companySources, "SYSTEM").map((id) => `/rest/companies/${id}`),
    ]);
    const left = (kind: string) => twenty.records.get(kind)?.map((record) => record.id);
    expect(left("companies")).toEqual(made(companies, companySources, "API"));
    expect(left("people")).toEqual(made(people, personSources, "API"));
    expect(left("opportunities")).toEqual(made(deals, dealSources, "API"));
    expect(left("notes")).toEqual(notes);
    expect(left("noteTargets")).toEqual(links);

    // A second run finds nothing to delete.
    sent.length = 0;
    expect(await removeSeedRecords(logged, base, KEY)).toBe(0);
    expect(deletes()).toEqual([]);
    expect(sent.length).toBeGreaterThan(0);
  });

  test("a record already gone is skipped, any other refusal stops with its status", async () => {
    twenty.add("people", "SYSTEM");
    const kept = twenty.add("companies", "SYSTEM");
    expect(await removeSeedRecords(answering(404), base, KEY)).toBe(0);
    const error = await stopped(removeSeedRecords(answering(500), base, KEY));
    expect(error).toBeInstanceOf(BootstrapError);
    expect(error?.status).toBe(500);
    expect(error?.message.includes(KEY)).toBe(false);
    expect(twenty.records.get("companies")?.map((record) => record.id)).toEqual([kept]);
  });

  test("a key Twenty refuses and an engine that is gone both stop the run", async () => {
    const refused = await stopped(removeSeedRecords(http, base, "key-unknown"));
    expect(refused).toBeInstanceOf(BootstrapError);
    expect(refused?.status).toBe(401);
    await twenty.stop();
    const gone = await stopped(removeSeedRecords(http, base, KEY));
    expect(gone).toBeInstanceOf(BootstrapError);
    expect(gone?.status).toBe(0);
  });
});

/** The `createOneField` calls Twenty got. */
const created = () => twenty.calls.filter((call) => call.op === "createOneField");

describe("ensureOwnerFields", () => {
  const KEY = "key-owner";

  beforeEach(() => {
    twenty.tokens.add(KEY);
  });

  test("adds the owner field to companies and opportunities once, with the API key, as a nullable UUID", async () => {
    expect(OWNER_FIELD).toBe("omzOwnerId");
    expect(twenty.hasField("company", OWNER_FIELD)).toBe(false);
    expect(await ensureOwnerFields(http, base, KEY)).toBe(2);
    expect(twenty.made).toEqual([
      { object: "company", name: OWNER_FIELD, label: OWNER_LABEL, type: "UUID", isNullable: true, description: expect.any(String) },
      { object: "opportunity", name: OWNER_FIELD, label: OWNER_LABEL, type: "UUID", isNullable: true, description: expect.any(String) },
    ]);
    expect(created().map((call) => (call.variables["input"] as { field: { objectMetadataId: string } }).field.objectMetadataId)).toEqual([
      twenty.objects.get("company")?.id ?? "",
      twenty.objects.get("opportunity")?.id ?? "",
    ]);
    // Every metadata call carries the workspace API key; nothing else is touched.
    expect(twenty.calls.every((call) => call.token === KEY)).toBe(true);
    expect(twenty.ops()).toEqual(["objects", "createOneField", "createOneField"]);
    for (const object of ["person", "note", "noteTarget"]) expect(twenty.hasField(object, OWNER_FIELD)).toBe(false);

    // Every later pass finds both and makes nothing.
    twenty.calls.length = 0;
    expect(await ensureOwnerFields(http, base, KEY)).toBe(0);
    expect(twenty.ops()).toEqual(["objects"]);
    expect(twenty.made).toHaveLength(2);
  });

  test("an engine with the field on one object gets it on the other only", async () => {
    twenty.objects.get("company")?.fields.add(OWNER_FIELD);
    expect(await ensureOwnerFields(http, base, KEY)).toBe(1);
    expect(twenty.made.map((field) => field.object)).toEqual(["opportunity"]);
    expect(twenty.hasField("company", OWNER_FIELD) && twenty.hasField("opportunity", OWNER_FIELD)).toBe(true);
  });

  test("a field another pass made meanwhile counts as made; a refusal that leaves it missing stops with the step", async () => {
    twenty.raceOn = "company";
    expect(await ensureOwnerFields(http, base, KEY)).toBe(1);
    expect(twenty.hasField("company", OWNER_FIELD) && twenty.hasField("opportunity", OWNER_FIELD)).toBe(true);
    expect(twenty.ops()).toEqual(["objects", "createOneField", "objects", "createOneField"]);

    const fresh = new FakeTwenty();
    fresh.tokens.add(KEY);
    fresh.failOn = "createOneField";
    const at = `http://${fresh.start()}`;
    try {
      const error = await stopped(ensureOwnerFields(http, at, KEY));
      expect(error).toBeInstanceOf(BootstrapError);
      expect(error?.step).toBe("the owner field");
      expect(error?.message.includes(KEY)).toBe(false);
      expect(fresh.hasField("company", OWNER_FIELD)).toBe(false);
    } finally {
      await fresh.stop();
    }
  });

  test("waits while a new workspace still runs Twenty's deferred schema work, then adds the fields", async () => {
    // As Twenty v2.74.0 answered live for about 2 seconds after activation.
    twenty.busy = 3;
    expect(await ensureOwnerFields(http, base, KEY, undefined, { totalMs: 5_000, stepMs: 5 })).toBe(2);
    expect(created()).toHaveLength(5);
    expect(twenty.hasField("company", OWNER_FIELD) && twenty.hasField("opportunity", OWNER_FIELD)).toBe(true);
  });

  test("stops waiting at the bound with Twenty's code, and at once when the caller aborts", async () => {
    twenty.busy = 1_000;
    const late = await stopped(ensureOwnerFields(http, base, KEY, undefined, { totalMs: 30, stepMs: 5 }));
    expect(late).toBeInstanceOf(BootstrapError);
    expect([late?.step, late?.code, late?.subCode]).toEqual(["the owner field", "CONFLICT", SCHEMA_BUSY]);
    expect(twenty.hasField("company", OWNER_FIELD)).toBe(false);
    const controller = new AbortController();
    const running = ensureOwnerFields(http, base, KEY, controller.signal, { totalMs: 60_000, stepMs: 5 });
    setTimeout(() => controller.abort(), 20);
    const aborted = await running.then(() => null).catch((caught: unknown) => caught);
    expect(aborted).not.toBeInstanceOf(BootstrapError);
    expect((aborted as Error).name).toBe("AbortError");
  });

  test("a key Twenty refuses, an engine without companies and an engine that is gone all stop the pass", async () => {
    const refused = await stopped(ensureOwnerFields(http, base, "key-unknown"));
    expect([refused?.step, refused?.code]).toEqual(["the objects", "UNAUTHENTICATED"]);
    twenty.objects.delete("company");
    const missing = await stopped(ensureOwnerFields(http, base, KEY));
    expect([missing?.step, missing?.message.includes("company")]).toEqual(["the objects", true]);
    expect(twenty.made).toEqual([]);
    await twenty.stop();
    const gone = await stopped(ensureOwnerFields(http, base, KEY));
    expect([gone?.step, gone?.status]).toEqual(["the objects", 0]);
  });
});
