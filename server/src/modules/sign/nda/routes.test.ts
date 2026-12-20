// The NDA routes on a real PostgreSQL database (TempDb) against a fake engine that checks Documenso 2.23.1's
// request shapes (`packages/trpc/server/document-router`, `recipient-router`, `field-router`) and answers
// with its response shapes.

// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import { MOCKED, PERSON } from "../test-support.ts";

import { describe, expect, test } from "bun:test";

import { Hono, type MiddlewareHandler } from "hono";

import { Actor, type AppState, type OmzEnv, onError, settings } from "../../../core/index.ts";
import { TempDb, moduleApp, testState } from "../../../core/testing.ts";

const { spec } = await import("../index.ts");
const { secretName } = await import("../people.ts");
const { stateDefault } = await import("../engine.ts");
const { starterOf } = await import("./starters.ts");
const { NO_COMPANY_FIX } = await import("./routes.ts");
const mcp = await import("../../mcp/index.ts");

type Json = Record<string, unknown>;

interface Call {
  path: string;
  body: Json;
  file?: Uint8Array;
}

function answer(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

/** A Documenso stand-in: one document at a time, the calls it got, and a path that fails when asked. */
function fakeEngine() {
  const calls: Call[] = [];
  let failOn: string | null = null;
  let doc: Json | null = null;
  let nextRecipient = 100;
  let nextField = 500;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname.replace(/^\/api\/v2/u, "");
      if (request.headers.get("authorization") !== "Bearer api_tok") return new Response("{}", { status: 401 });
      if (request.method === "GET") {
        if (path === "/document/41" && doc !== null) return answer(doc);
        return answer({ message: "not found" }, 404);
      }
      let sent: Json = {};
      let file: Uint8Array | undefined;
      if ((request.headers.get("content-type") ?? "").startsWith("multipart/form-data")) {
        const form = await request.formData();
        const payload = form.get("payload");
        sent = JSON.parse(typeof payload === "string" ? payload : await (payload as Blob).text()) as Json;
        const part = form.get("file") as File;
        expect(part.type).toBe("application/pdf");
        file = new Uint8Array(await part.arrayBuffer());
      } else {
        sent = (await request.json()) as Json;
      }
      calls.push({ path, body: sent, ...(file === undefined ? {} : { file }) });
      if (failOn === path) return answer({ message: "refused" }, 400);
      switch (path) {
        case "/document/create":
          doc = {
            id: 41,
            envelopeId: "envelope_41",
            title: sent["title"],
            status: "DRAFT",
            source: "DOCUMENT",
            templateId: null,
            createdAt: "2026-12-20T10:00:00.000Z",
            updatedAt: "2026-12-20T10:00:00.000Z",
            completedAt: null,
            documentMeta: { signingOrder: "PARALLEL", distributionMethod: "NONE", subject: null, message: null },
            user: { id: 3, name: "Ada", email: "ada@example.com" },
            recipients: [],
            fields: [],
          };
          return answer({ envelopeId: "envelope_41", id: 41 });
        case "/document/recipient/create-many": {
          const made = (sent["recipients"] as Json[]).map((r) => ({
            id: nextRecipient++,
            name: r["name"],
            email: r["email"],
            role: r["role"],
            signingOrder: r["signingOrder"],
            signingStatus: "NOT_SIGNED",
            readStatus: "NOT_OPENED",
            token: `tok-${nextRecipient}`,
          }));
          if (doc !== null) (doc["recipients"] as Json[]).push(...made);
          return answer({ recipients: made });
        }
        case "/document/field/create-many": {
          const made = (sent["fields"] as Json[]).map((f) => ({
            id: nextField++,
            recipientId: f["recipientId"],
            type: f["type"],
            page: f["pageNumber"],
            positionX: f["pageX"],
            positionY: f["pageY"],
            width: f["width"],
            height: f["height"],
            inserted: false,
            fieldMeta: f["fieldMeta"],
          }));
          if (doc !== null) (doc["fields"] as Json[]).push(...made);
          return answer({ fields: made });
        }
        case "/document/distribute":
          if (doc !== null) doc["status"] = "PENDING";
          return answer(doc);
        case "/document/delete":
          doc = null;
          return answer({ success: true });
        default:
          return answer({ message: "unknown" }, 404);
      }
    },
  });
  return {
    server,
    calls,
    addr: `127.0.0.1:${server.port}`,
    fail: (path: string | null) => (failOn = path),
    setStatus: (status: string) => doc !== null && (doc["status"] = status),
    reset: () => {
      calls.length = 0;
      doc = null;
    },
  };
}

interface Setup {
  state: AppState;
  app: Hono<OmzEnv>;
  as: (roles: string) => (path: string, init?: { method?: string; body?: unknown }) => Promise<Response>;
  /** `/mcp` in front of the module's routes, as the server mounts it. */
  mcpApp: Hono<OmzEnv>;
  close: () => Promise<void>;
}

/** Sign on a new database, the engine installed at `upstream`, with Ada signed in holding the roles each call names. */
async function setUp(upstream: string): Promise<Setup | null> {
  const temp = await TempDb.create();
  if (temp === null) return null;
  const specs = [];
  if (!MOCKED.has("../services/index.ts")) specs.push((await import("../../services/index.ts")).spec());
  specs.push(spec(), mcp.spec());
  // `Authorization: Bearer <roles>` signs Ada in with those roles; MCP forwards the header to each call.
  const state = testState(specs, {
    authenticator: (_state, headers) =>
      Promise.resolve(
        Actor.user({
          id: PERSON,
          email: "ada@example.com",
          roles: (headers.get("authorization") ?? "").replace(/^Bearer /u, "").split(",").filter(Boolean),
        }),
      ),
  });
  await state.attachDb(await temp.connect());
  const sql = state.db().sql;
  const people = await sql.unsafe("SELECT to_regclass('omz.people') AS t");
  if (people[0]?.t === null) {
    await sql.unsafe(
      "CREATE TABLE omz.people (id uuid PRIMARY KEY, email text NOT NULL, name text NOT NULL, active boolean NOT NULL DEFAULT true)",
    );
  }
  await sql.unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)", [PERSON, "ada@example.com", "Ada"]);
  await sql.unsafe(
    "INSERT INTO omz.sign_people (person_id, engine_user, engine_team, email, active) VALUES ($1, 1, 1, $2, true)",
    [PERSON, "ada@example.com"],
  );
  const { putSecret } = (await import("../../services/index.ts")) as {
    putSecret: (app: AppState, module: string, name: string, value: string) => Promise<void>;
  };
  await putSecret(state, "sign", secretName(PERSON), "api_tok");
  await settings.set(sql, "sign.engine", { ...stateDefault(), phase: "installed", enabled: true, upstream, public_url: "https://sign.example.com" });
  const app = moduleApp(state, [spec()]);
  const authenticate: MiddlewareHandler<OmzEnv> = async (c, next) => {
    c.set("actor", await state.authenticator()(state, c.req.raw.headers));
    await next();
  };
  const mcpApp = new Hono<OmzEnv>();
  mcpApp.onError(onError);
  mcpApp.use("*", authenticate);
  mcpApp.route("/", mcp.routes(state, app));
  const as =
    (roles: string) =>
    async (path: string, init: { method?: string; body?: unknown } = {}) =>
      await app.request(path, {
        method: init.method ?? "GET",
        headers: { authorization: `Bearer ${roles}`, ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
  return {
    state,
    app,
    as,
    mcpApp,
    close: async () => {
      await state.db().close();
      await temp.drop();
    },
  };
}

const ADMIN = "sign:read,sign:write,sign:admin";
const SENDER = "sign:read,sign:write";
const READER = "sign:read";

const COUNTERPARTY = {
  counterparty_name: "Jordan Example",
  counterparty_email: "jordan@example.com",
  counterparty_company: "Example Corp",
  effective_date: "December 20, 2026",
};

async function body(response: Response): Promise<Json> {
  return (await response.json()) as Json;
}

describe("nda routes", () => {
  test("starters load once, and an admin edits, deletes, creates and resets the wording", async () => {
    const engine = fakeEngine();
    const setup = await setUp(engine.addr);
    if (setup === null) {
      engine.server.stop(true);
      return;
    }
    try {
      const admin = setup.as(ADMIN);
      const sender = setup.as(SENDER);
      const listed = await body(await sender("/api/v1/sign/nda"));
      const items = listed["items"] as Json[];
      expect(items.map((i) => i["kind"])).toEqual(["nda", "mnda"]);
      for (const item of items) {
        expect(item["modified"]).toBe(false);
        expect(item["version"]).toBe(1);
        expect((item["starter"] as Json)["license"]).toBe("CC BY 4.0");
      }
      expect(items[0]?.["fields"]).toEqual(["effective_date", "our_company"]);
      expect((listed["fields"] as Json[]).length).toBe(6);
      const mnda = starterOf("mnda");
      expect((await body(await sender("/api/v1/sign/nda/mnda")))["html"]).toBe(mnda.html);

      // Only an admin changes the wording.
      const edited = mnda.html.replace(
        "<p>Neither party has changed",
        '<p>Signed for <span data-field="our_company"></span> by <span data-field="our_signer"></span>.</p><p>Neither party has changed',
      );
      expect((await sender("/api/v1/sign/nda/mnda", { method: "PATCH", body: { html: edited } })).status).toBe(403);
      const patched = await admin("/api/v1/sign/nda/mnda", { method: "PATCH", body: { html: edited, title: "Mutual NDA" } });
      expect(patched.status).toBe(200);
      const saved = await body(patched);
      expect([saved["modified"], saved["version"], saved["title"]]).toEqual([true, 2, "Mutual NDA"]);
      expect(saved["fields"]).toEqual(["effective_date", "our_signer", "our_company"]);
      expect(saved["updated_by"]).toBe(PERSON);
      const bad = await admin("/api/v1/sign/nda/mnda", { method: "PATCH", body: { html: '<p><span data-field="ssn"></span></p>' } });
      expect(bad.status).toBe(422);
      expect(((await body(bad))["error"] as Json)["code"]).toBe("sign_invalid");
      expect((await admin("/api/v1/sign/nda/other")).status).toBe(404);

      // Delete, and it stays deleted; create from the starter, or with wording of your own.
      expect((await sender("/api/v1/sign/nda/nda", { method: "DELETE" })).status).toBe(403);
      expect((await admin("/api/v1/sign/nda/nda", { method: "DELETE" })).status).toBe(204);
      const gone = await sender("/api/v1/sign/nda/nda");
      expect(gone.status).toBe(404);
      expect(((await body(gone))["error"] as Json)["code"]).toBe("sign_nda_missing");
      expect(((await body(await sender("/api/v1/sign/nda")))["items"] as Json[]).map((i) => i["kind"])).toEqual(["mnda"]);
      expect((await admin("/api/v1/sign/nda/nda", { method: "DELETE" })).status).toBe(404);
      const own = await admin("/api/v1/sign/nda", { method: "POST", body: { kind: "nda", html: "<h1>Our NDA</h1><p>Words.</p>" } });
      expect(own.status).toBe(201);
      const ownBody = await body(own);
      expect([ownBody["starter"], ownBody["modified"], ownBody["title"]]).toEqual([null, false, "NDA"]);
      expect((await admin("/api/v1/sign/nda", { method: "POST", body: { kind: "nda" } })).status).toBe(409);
      expect((await admin("/api/v1/sign/nda/nda", { method: "DELETE" })).status).toBe(204);
      const again = await body(await admin("/api/v1/sign/nda", { method: "POST", body: { kind: "nda" } }));
      expect([again["html"], again["modified"], (again["starter"] as Json)["id"]]).toEqual([
        starterOf("nda").html,
        false,
        "common-paper-one-way-nda",
      ]);

      // Reset brings the starter back.
      expect((await sender("/api/v1/sign/nda/mnda/reset", { method: "POST" })).status).toBe(403);
      const reset = await body(await admin("/api/v1/sign/nda/mnda/reset", { method: "POST" }));
      expect([reset["html"], reset["modified"], reset["title"], reset["version"]]).toEqual([
        mnda.html,
        false,
        mnda.manifest.title,
        3,
      ]);

      // Every change is in the audit log, with no wording or personal data.
      const audit = await setup.state.db().sql.unsafe("SELECT action, data FROM omz.audit_log ORDER BY at, id");
      expect(audit.map((r) => r["action"])).toEqual([
        "sign.nda.update",
        "sign.nda.delete",
        "sign.nda.create",
        "sign.nda.delete",
        "sign.nda.create",
        "sign.nda.reset",
      ]);
    } finally {
      await setup.close();
      engine.server.stop(true);
    }
  });

  test("settings: our company and signer, the workspace name as default, admin only", async () => {
    const engine = fakeEngine();
    const setup = await setUp(engine.addr);
    if (setup === null) {
      engine.server.stop(true);
      return;
    }
    try {
      const admin = setup.as(ADMIN);
      const sender = setup.as(SENDER);
      const empty = await body(await sender("/api/v1/sign/nda-settings"));
      expect(empty).toEqual({ company: null, signer_name: null, signer_email: null, company_default: null });
      await settings.set(setup.state.db().sql, "platform.workspace.name", "Example Workspace");
      expect((await body(await sender("/api/v1/sign/nda-settings")))["company_default"]).toBe("Example Workspace");
      const put = { company: "Example Labs", signer_name: "Sam Signer", signer_email: "sam@example.com" };
      expect((await sender("/api/v1/sign/nda-settings", { method: "PUT", body: put })).status).toBe(403);
      expect(await body(await admin("/api/v1/sign/nda-settings", { method: "PUT", body: put }))).toEqual({
        ...put,
        company_default: "Example Workspace",
      });
      const half = await admin("/api/v1/sign/nda-settings", { method: "PUT", body: { company: "", signer_name: "Sam" } });
      expect(half.status).toBe(422);
      const notEmail = await admin("/api/v1/sign/nda-settings", { method: "PUT", body: { signer_name: "Sam", signer_email: "nope" } });
      expect(notEmail.status).toBe(422);
      const cleared = await body(await admin("/api/v1/sign/nda-settings", { method: "PUT", body: { company: " " } }));
      expect([cleared["company"], cleared["signer_name"]]).toEqual([null, null]);
      expect((await setup.as("")("/api/v1/sign/nda-settings")).status).toBe(403);
    } finally {
      await setup.close();
      engine.server.stop(true);
    }
  });

  test("preview answers the PDF, or base64 with the field positions", async () => {
    const engine = fakeEngine();
    const setup = await setUp(engine.addr);
    if (setup === null) {
      engine.server.stop(true);
      return;
    }
    try {
      const reader = setup.as(READER);
      const pdf = await reader("/api/v1/sign/nda/mnda/preview", { method: "POST", body: { values: { counterparty_company: "Example Corp" } } });
      expect(pdf.status).toBe(200);
      expect(pdf.headers.get("content-type")).toBe("application/pdf");
      const bytes = new Uint8Array(await pdf.arrayBuffer());
      expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
      const json = await body(
        await reader("/api/v1/sign/nda/nda/preview?encoding=base64", {
          method: "POST",
          body: { html: '<h1>Draft</h1><p>For <span data-field="counterparty_name"></span>.</p>' },
        }),
      );
      expect(json["pages"]).toBe(1);
      expect(Buffer.from(json["pdf_base64"] as string, "base64").subarray(0, 5).toString()).toBe("%PDF-");
      // Wording without a signature block gets one at the end; the one-way NDA has the counterparty's fields only.
      expect((json["fields"] as Json[]).map((f) => `${f["party"]}:${f["type"]}`)).toEqual([
        "counterparty:signature",
        "counterparty:name",
        "counterparty:title",
        "counterparty:email",
        "counterparty:date",
      ]);
      // Previewing saves nothing.
      expect((await body(await reader("/api/v1/sign/nda/nda")))["html"]).toBe(starterOf("nda").html);
      expect(engine.calls).toEqual([]);
      expect((await setup.as("")("/api/v1/sign/nda/nda/preview", { method: "POST", body: {} })).status).toBe(403);
    } finally {
      await setup.close();
      engine.server.stop(true);
    }
  });

  test("send makes the engine calls of a document sent by hand, and keeps a frozen copy", async () => {
    const engine = fakeEngine();
    const setup = await setUp(engine.addr);
    if (setup === null) {
      engine.server.stop(true);
      return;
    }
    try {
      const admin = setup.as(ADMIN);
      const sender = setup.as(SENDER);
      // A reader may not send, and a send needs our company.
      expect((await setup.as(READER)("/api/v1/sign/nda/mnda/send", { method: "POST", body: COUNTERPARTY })).status).toBe(403);
      const noCompany = await sender("/api/v1/sign/nda/mnda/send", { method: "POST", body: COUNTERPARTY });
      expect(noCompany.status).toBe(409);
      const refusal = (await body(noCompany))["error"] as Json;
      expect(refusal["code"]).toBe("sign_nda_no_company");
      // The refusal names where to fix it, after the message it always had.
      expect(String(refusal["message"])).toStartWith("our company is not set");
      expect(String(refusal["message"])).toContain(NO_COMPANY_FIX);
      expect(engine.calls).toEqual([]);
      const badEmail = await sender("/api/v1/sign/nda/mnda/send", { method: "POST", body: { ...COUNTERPARTY, counterparty_email: "x" } });
      expect(badEmail.status).toBe(422);
      await admin("/api/v1/sign/nda-settings", { method: "PUT", body: { company: "Example Labs" } });

      const sent = await sender("/api/v1/sign/nda/mnda/send", { method: "POST", body: COUNTERPARTY });
      expect(sent.status).toBe(201);
      const result = await body(sent);
      const document = result["document"] as Json;
      expect([document["id"], document["status"], document["title"]]).toEqual([
        "41",
        "pending",
        "Mutual Non-Disclosure Agreement: Example Corp",
      ]);
      expect((document["recipients"] as Json[]).map((r) => r["email"])).toEqual(["ada@example.com", "jordan@example.com"]);

      // The engine calls, in order and in Documenso's shapes.
      expect(engine.calls.map((c) => c.path)).toEqual([
        "/document/create",
        "/document/recipient/create-many",
        "/document/field/create-many",
        "/document/distribute",
      ]);
      const [create, recipients, fields, distribute] = engine.calls;
      expect(create?.body).toEqual({
        meta: { distributionMethod: "NONE", signingOrder: "PARALLEL" },
        title: "Mutual Non-Disclosure Agreement: Example Corp",
      });
      expect(new TextDecoder().decode(create?.file?.slice(0, 5))).toBe("%PDF-");
      expect(recipients?.body).toEqual({
        documentId: 41,
        recipients: [
          { email: "ada@example.com", name: "Ada", role: "SIGNER", signingOrder: 1 },
          { email: "jordan@example.com", name: "Jordan Example", role: "SIGNER", signingOrder: 2 },
        ],
      });
      const placed = fields?.body["fields"] as Json[];
      expect(fields?.body["documentId"]).toBe(41);
      expect(placed.length).toBe(10);
      expect(placed.map((f) => `${f["recipientId"]}:${f["type"]}`)).toEqual([
        "100:SIGNATURE",
        "100:NAME",
        "100:TEXT",
        "100:EMAIL",
        "100:DATE",
        "101:SIGNATURE",
        "101:NAME",
        "101:TEXT",
        "101:EMAIL",
        "101:DATE",
      ]);
      for (const field of placed) {
        expect(Object.keys(field).toSorted()).toEqual(["fieldMeta", "height", "pageNumber", "pageX", "pageY", "recipientId", "type", "width"]);
        expect(field["pageNumber"]).toBe(1);
        for (const key of ["pageX", "pageY", "width", "height"]) {
          const n = field[key] as number;
          expect(n > 0 && n < 100).toBe(true);
        }
      }
      expect(placed[0]?.["fieldMeta"]).toEqual({ required: true, type: "signature" });
      expect(placed[2]?.["fieldMeta"]).toEqual({ label: "Title", required: false, type: "text" });
      expect(distribute?.body).toEqual({ documentId: 41, meta: { distributionMethod: "NONE" } });

      // The frozen copy, readable by anyone who may read the document.
      const copy = result["sent"] as Json;
      expect(copy["values"]).toEqual({
        counterparty_name: "Jordan Example",
        counterparty_company: "Example Corp",
        counterparty_email: "jordan@example.com",
        effective_date: "December 20, 2026",
        our_signer: "Ada",
        our_company: "Example Labs",
      });
      expect([copy["document_id"], copy["kind"], copy["modified"], copy["pages"], copy["starter"]]).toEqual([
        "41",
        "mnda",
        false,
        3,
        "common-paper-mutual-nda-1.0",
      ]);
      expect(copy["pdf_sha256"]).toBe(new Bun.CryptoHasher("sha256").update(create?.file ?? new Uint8Array()).digest("hex"));
      const frozen = await body(await setup.as(READER)("/api/v1/sign/documents/41/nda"));
      expect(frozen).toEqual(copy);

      // Editing the wording afterwards leaves the copy as it was sent.
      await admin("/api/v1/sign/nda/mnda", { method: "PATCH", body: { html: "<h1>New wording</h1>" } });
      expect(await body(await setup.as(READER)("/api/v1/sign/documents/41/nda"))).toEqual(copy);

      // Deleting the document in Sign deletes its copy.
      engine.setStatus("COMPLETED");
      expect((await sender("/api/v1/sign/documents/41", { method: "DELETE" })).status).toBe(204);
      const rows = await setup.state.db().sql.unsafe("SELECT count(*)::int AS n FROM omz.sign_nda_sent");
      expect(rows[0]?.["n"]).toBe(0);

      // Counterparty details stay out of the audit log.
      const audit = await setup.state.db().sql.unsafe("SELECT data::text AS d FROM omz.audit_log");
      expect(audit.some((r) => String(r["d"]).includes("jordan@example.com") || String(r["d"]).includes("Jordan"))).toBe(false);
    } finally {
      await setup.close();
      engine.server.stop(true);
    }
  });

  test("the one-way NDA goes to the counterparty alone, our signer from the settings", async () => {
    const engine = fakeEngine();
    const setup = await setUp(engine.addr);
    if (setup === null) {
      engine.server.stop(true);
      return;
    }
    try {
      await setup.as(ADMIN)("/api/v1/sign/nda-settings", {
        method: "PUT",
        body: { company: "Example Labs", signer_name: "Sam Signer", signer_email: "sam@example.com" },
      });
      const sent = await setup.as(SENDER)("/api/v1/sign/nda/nda/send", { method: "POST", body: COUNTERPARTY });
      expect(sent.status).toBe(201);
      const recipients = engine.calls.find((c) => c.path === "/document/recipient/create-many");
      expect(recipients?.body["recipients"]).toEqual([
        { email: "jordan@example.com", name: "Jordan Example", role: "SIGNER", signingOrder: 1 },
      ]);
      const fields = engine.calls.find((c) => c.path === "/document/field/create-many")?.body["fields"] as Json[];
      expect(fields.map((f) => f["recipientId"])).toEqual([100, 100, 100, 100, 100]);
      const copy = (await body(sent))["sent"] as Json;
      expect((copy["values"] as Json)["our_signer"]).toBe("Sam Signer");
    } finally {
      await setup.close();
      engine.server.stop(true);
    }
  });

  test("a send the engine refuses leaves no draft and no copy behind", async () => {
    const engine = fakeEngine();
    const setup = await setUp(engine.addr);
    if (setup === null) {
      engine.server.stop(true);
      return;
    }
    try {
      await setup.as(ADMIN)("/api/v1/sign/nda-settings", { method: "PUT", body: { company: "Example Labs" } });
      for (const path of ["/document/field/create-many", "/document/distribute"]) {
        engine.reset();
        engine.fail(path);
        const sent = await setup.as(SENDER)("/api/v1/sign/nda/mnda/send", { method: "POST", body: COUNTERPARTY });
        expect(sent.status).toBe(422);
        expect(engine.calls.at(-1)).toEqual({ path: "/document/delete", body: { documentId: 41 } });
        const rows = await setup.state.db().sql.unsafe("SELECT count(*)::int AS n FROM omz.sign_nda_sent");
        expect(rows[0]?.["n"]).toBe(0);
        const sends = await setup.state.db().sql.unsafe("SELECT count(*)::int AS n FROM omz.audit_log WHERE action = 'sign.nda.send'");
        expect(sends[0]?.["n"]).toBe(0);
      }
    } finally {
      await setup.close();
      engine.server.stop(true);
    }
  });

  test("every NDA operation is an MCP tool that runs as the caller", async () => {
    const engine = fakeEngine();
    const setup = await setUp(engine.addr);
    if (setup === null) {
      engine.server.stop(true);
      return;
    }
    try {
      const rpc = async (roles: string, method: string, params: unknown) => {
        const response = await setup.mcpApp.request("/mcp", {
          method: "POST",
          headers: {
            host: "127.0.0.1:18140",
            authorization: `Bearer ${roles}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        const text = await response.text();
        const line = text.split("\n").find((l) => l.startsWith("data:"));
        return JSON.parse(line === undefined ? text : line.slice(5)) as Json;
      };
      const listed = (await rpc(ADMIN, "tools/list", {}))["result"] as { tools: { name: string }[] };
      const names = listed.tools.map((t) => t.name).filter((n) => n.startsWith("sign_nda"));
      expect(names.toSorted()).toEqual([
        "sign_nda_create",
        "sign_nda_delete",
        "sign_nda_get",
        "sign_nda_list",
        "sign_nda_preview",
        "sign_nda_reset",
        "sign_nda_send",
        "sign_nda_sent_get",
        "sign_nda_settings_get",
        "sign_nda_settings_set",
        "sign_nda_update",
      ]);
      const call = async (roles: string, name: string, args: unknown) =>
        (await rpc(roles, "tools/call", { name, arguments: args }))["result"] as Json;
      const got = await call(SENDER, "sign_nda_get", { kind: "mnda" });
      expect((got["structuredContent"] as Json)["html"]).toBe(starterOf("mnda").html);
      const updated = await call(ADMIN, "sign_nda_update", {
        kind: "mnda",
        body: { html: '<p>For <span data-field="counterparty_company"></span>.</p>' },
      });
      expect((updated["structuredContent"] as Json)["fields"]).toEqual(["counterparty_company"]);
      const refused = await call(SENDER, "sign_nda_update", { kind: "mnda", body: { html: "<p>x</p>" } });
      expect(refused["isError"]).toBe(true);
      const preview = await call(READER, "sign_nda_preview", { kind: "mnda", encoding: "base64", body: {} });
      expect((preview["structuredContent"] as Json)["pages"]).toBe(1);
      const reset = await call(ADMIN, "sign_nda_reset", { kind: "mnda" });
      expect((reset["structuredContent"] as Json)["modified"]).toBe(false);
      const set = await call(ADMIN, "sign_nda_settings_set", { body: { company: "Example Labs" } });
      expect((set["structuredContent"] as Json)["company"]).toBe("Example Labs");
      const sent = await call(SENDER, "sign_nda_send", { kind: "nda", body: COUNTERPARTY });
      expect(((sent["structuredContent"] as Json)["document"] as Json)["status"]).toBe("pending");
      const copy = await call(READER, "sign_nda_sent_get", { id: "41" });
      expect((copy["structuredContent"] as Json)["kind"]).toBe("nda");
    } finally {
      await setup.close();
      engine.server.stop(true);
    }
  });
});
