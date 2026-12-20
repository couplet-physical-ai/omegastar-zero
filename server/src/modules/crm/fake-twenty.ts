/**
 * A stand-in for Twenty's auth and REST surface, for tests.
 * It covers the `/metadata` GraphQL calls `bootstrap.ts` makes, the REST lists and deletes it uses, and `/healthz`.
 *
 * It answers from memory, on 127.0.0.1, the way Twenty v2.74.0 does.
 * Errors come as HTTP 200 with `errors`, and there is one workspace only.
 * Activation makes sample records by `SYSTEM`.
 * The metadata API is open to the API key.
 * `objects` answers 10 objects unless `paging` asks for more.
 * A field name used twice is refused.
 */

interface FakeRecord {
  id: string;
  createdBy: { source: string };
}

export interface Call {
  /** The GraphQL field called, or `<METHOD> <path>` for REST. */
  op: string;
  variables: Record<string, unknown>;
  token: string | null;
}

const KINDS = ["companies", "people", "opportunities", "notes", "noteTargets"] as const;
/**
 * Some of Twenty's objects with a few of their fields.
 * Company and opportunity sit past the first 10, as in a real workspace of about 40 objects.
 * So a query without `paging` misses them, as it would on Twenty.
 */
const OBJECTS: [string, string[]][] = [
  ["person", ["id", "name", "emails", "companyId"]],
  ["note", ["id", "title", "bodyV2"]],
  ["noteTarget", ["id", "noteId", "targetCompanyId"]],
  ["task", ["id", "title"]],
  ["taskTarget", ["id", "taskId"]],
  ["workspaceMember", ["id", "name"]],
  ["attachment", ["id", "name"]],
  ["blocklist", ["id", "handle"]],
  ["calendarEvent", ["id", "title"]],
  ["connectedAccount", ["id", "handle"]],
  ["favorite", ["id", "position"]],
  ["company", ["id", "name", "domainName", "accountOwner"]],
  ["opportunity", ["id", "name", "stage", "owner"]],
];

/** A field made through `createOneField`, as asked. */
export interface MadeField {
  object: string;
  name: string;
  label: string;
  type: string;
  isNullable: unknown;
  description: unknown;
}
export const ROLE_ID = "01a29220-0000-7000-8000-000000000001";
const ACCESS = /^access-[0-9]+$/u;

/** Twenty's GraphQL error: HTTP 200 with `errors` and no data. */
function fail(message: string, code: string, subCode?: string): Response {
  return Response.json({ errors: [{ message, extensions: subCode === undefined ? { code } : { subCode, code } }], data: null });
}

export class FakeTwenty {
  readonly calls: Call[] = [];
  users = new Map<string, string>();
  workspace: { id: string; status: string } | null = null;
  agnostic = new Map<string, string>();
  logins = new Map<string, string>();
  access = new Set<string>();
  keys = new Map<string, { id: string; expiresAt: string; roleId: string }>();
  tokens = new Set<string>();
  records = new Map<string, FakeRecord[]>(KINDS.map((kind) => [kind, []]));
  /** REST pages are this long, whatever `limit` asks, so paging is exercised. */
  pageSize = 2;
  healthy = true;
  /** How many times `/healthz` was asked. */
  healthChecks = 0;
  /** While set, `/healthz` answers only once it settles: a slow engine. */
  healthGate: Promise<void> | null = null;
  /** A GraphQL field that answers an error. */
  failOn: string | null = null;
  /** Each object's id and field names, by `nameSingular`. */
  objects = new Map<string, { id: string; fields: Set<string> }>();
  /** Every field `createOneField` made. */
  readonly made: MadeField[] = [];
  /**
   * An object whose next `createOneField` loses a race: the field appears (another caller made it) and this call
   * answers Twenty's duplicate-key failure.
   */
  raceOn: string | null = null;
  /**
   * How many more `createOneField` calls answer as Twenty does for a few seconds after activation, while the new
   * workspace's deferred schema work runs (CONFLICT, DEFERRED_WORKSPACE_MIGRATION_ACTIONS_IN_PROGRESS).
   */
  busy = 0;
  #n = 0;
  #server: ReturnType<typeof Bun.serve> | null = null;

  constructor() {
    for (const [name, fields] of OBJECTS) this.objects.set(name, { id: this.#uuid(), fields: new Set(fields) });
  }

  /** Whether `object` has the field `name`. */
  hasField(object: string, name: string): boolean {
    return this.objects.get(object)?.fields.has(name) === true;
  }

  start(): string {
    this.#server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: (req) => this.answer(req) });
    return `127.0.0.1:${this.#server.port}`;
  }

  async stop(): Promise<void> {
    await this.#server?.stop(true);
    this.#server = null;
  }

  #next(prefix: string): string {
    this.#n += 1;
    return `${prefix}-${this.#n}`;
  }

  #uuid(): string {
    this.#n += 1;
    return `01a29220-0000-7000-8000-${String(this.#n).padStart(12, "0")}`;
  }

  /** A record made through the API, which bootstrap keeps. */
  add(kind: (typeof KINDS)[number], source = "API"): string {
    const id = this.#uuid();
    this.records.get(kind)?.push({ id, createdBy: { source } });
    return id;
  }

  ops(): string[] {
    return this.calls.map((call) => call.op);
  }

  private async answer(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const auth = req.headers.get("authorization");
    const token = auth?.startsWith("Bearer ") === true ? auth.slice("Bearer ".length) : null;
    if (url.pathname === "/healthz") {
      this.healthChecks += 1;
      if (this.healthGate !== null) await this.healthGate;
      return this.healthy ? Response.json({ status: "ok" }) : new Response("starting", { status: 503 });
    }
    if (url.pathname === "/metadata" && req.method === "POST") {
      const body = (await req.json()) as { query: string; variables?: Record<string, unknown> };
      return this.graphql(body.query, body.variables ?? {}, token);
    }
    if (url.pathname.startsWith("/rest/")) return this.rest(req, url, token);
    return Response.json({ statusCode: 404, error: "NotFoundException", messages: ["Cannot find"] }, { status: 404 });
  }

  private graphql(query: string, variables: Record<string, unknown>, token: string | null): Response {
    const field = /\{\s*([A-Za-z]+)/u.exec(query)?.[1] ?? "";
    this.calls.push({ op: field, variables, token });
    if (this.failOn === field) return fail("refused by the stand-in", "INTERNAL_SERVER_ERROR");
    const data = (value: unknown): Response => Response.json({ data: { [field]: value } });
    const forSignIn = (email: string): { id: string; loginToken: string }[] => {
      if (this.workspace === null) return [];
      const loginToken = this.#next("login");
      this.logins.set(loginToken, email);
      return [{ id: this.workspace.id, loginToken }];
    };
    const tokens = (email: string): { accessOrWorkspaceAgnosticToken: { token: string } } => {
      const agnostic = this.#next("agnostic");
      this.agnostic.set(agnostic, email);
      return { accessOrWorkspaceAgnosticToken: { token: agnostic } };
    };
    const signedIn = token !== null && ACCESS.test(token) && this.access.has(token);
    // The metadata API takes a workspace's access token or one of its API keys.
    const metadata = signedIn || (token !== null && this.tokens.has(token));
    switch (field) {
      case "objects": {
        if (!metadata) return fail("Unauthenticated", "UNAUTHENTICATED");
        const first = Number(/paging:\s*\{\s*first:\s*(\d+)/u.exec(query)?.[1] ?? "10");
        const edges = [...this.objects].slice(0, first).map(([nameSingular, object]) => ({
          node: { id: object.id, nameSingular, fieldsList: [...object.fields].map((name) => ({ name })) },
        }));
        return data({ edges, pageInfo: { hasNextPage: first < this.objects.size } });
      }
      case "createOneField": {
        if (!metadata) return fail("Unauthenticated", "UNAUTHENTICATED");
        const input = (variables["input"] as { field?: Record<string, unknown> } | undefined)?.field ?? {};
        const found = [...this.objects].find(([, object]) => object.id === input["objectMetadataId"]);
        if (found === undefined) return fail("Object metadata not found", "NOT_FOUND");
        const [object, { fields }] = found;
        const name = String(input["name"]);
        if (this.busy > 0) {
          this.busy -= 1;
          return fail(`${this.busy + 1} deferred schema operation(s) are still running on workspace ${this.workspace?.id ?? ""}`, "CONFLICT", "DEFERRED_WORKSPACE_MIGRATION_ACTIONS_IN_PROGRESS");
        }
        if (this.raceOn === object) {
          this.raceOn = null;
          fields.add(name);
          return fail("Migration action 'create' for 'fieldMetadata' failed: duplicate key value violates unique constraint", "APPLICATION_INSTALLATION_FAILED");
        }
        // As Twenty v2.74.0 refuses a name an object already has.
        if (fields.has(name)) return fail("Multiple validation errors occurred while creating fields", "METADATA_VALIDATION_FAILED");
        fields.add(name);
        const type = String(input["type"]);
        this.made.push({ object, name, label: String(input["label"]), type, isNullable: input["isNullable"], description: input["description"] });
        return data({ id: this.#uuid(), name, type });
      }
      case "signUp": {
        const email = String(variables["email"]);
        // As Twenty v2.74.0 answers: its password rule first, then a person who exists, then a closed sign-up.
        if (!/^.{8,50}$/u.test(String(variables["password"]))) return fail("Password too weak", "BAD_USER_INPUT", "INVALID_INPUT");
        if (this.users.has(email)) return fail("User already exists", "FORBIDDEN", "USER_ALREADY_EXISTS");
        if (this.workspace !== null) return fail("Sign up is disabled", "FORBIDDEN_EXCEPTION");
        this.users.set(email, String(variables["password"]));
        return data({ tokens: tokens(email), availableWorkspaces: { availableWorkspacesForSignIn: [], availableWorkspacesForSignUp: [] } });
      }
      case "signIn": {
        const email = String(variables["email"]);
        if (this.users.get(email) !== String(variables["password"])) return fail("Wrong password", "FORBIDDEN_EXCEPTION");
        return data({ tokens: tokens(email), availableWorkspaces: { availableWorkspacesForSignIn: forSignIn(email), availableWorkspacesForSignUp: [] } });
      }
      case "signUpInNewWorkspace": {
        const email = token === null ? undefined : this.agnostic.get(token);
        if (email === undefined) return fail("Unauthenticated", "UNAUTHENTICATED");
        if (this.workspace !== null) return fail("Workspace creation is limited", "FORBIDDEN_EXCEPTION");
        this.workspace = { id: this.#uuid(), status: "PENDING_CREATION" };
        const [made] = forSignIn(email);
        return data({ loginToken: { token: made?.loginToken }, isEmailVerified: false, workspace: { id: this.workspace.id } });
      }
      case "getLoginTokenFromCredentials": {
        const email = String(variables["email"]);
        if (this.users.get(email) !== String(variables["password"])) return fail("Wrong password", "FORBIDDEN_EXCEPTION");
        const [made] = forSignIn(email);
        if (made === undefined) return fail("Workspace not found", "WORKSPACE_NOT_FOUND");
        return data({ loginToken: { token: made.loginToken } });
      }
      case "getAuthTokensFromLoginToken": {
        const loginToken = String(variables["loginToken"]);
        if (!this.logins.has(loginToken) || typeof variables["origin"] !== "string") return fail("Invalid login token", "UNAUTHENTICATED");
        this.logins.delete(loginToken);
        const access = this.#next("access");
        this.access.add(access);
        return data({ tokens: { accessOrWorkspaceAgnosticToken: { token: access }, refreshToken: null } });
      }
      case "currentWorkspace":
        if (!signedIn || this.workspace === null) return fail("Unauthenticated", "UNAUTHENTICATED");
        return data({ id: this.workspace.id, activationStatus: this.workspace.status });
      case "activateWorkspace":
        if (!signedIn || this.workspace === null) return fail("Unauthenticated", "UNAUTHENTICATED");
        if (this.workspace.status === "ACTIVE") return fail("Workspace is already active", "WORKSPACE_ALREADY_ACTIVATED");
        this.workspace.status = "ACTIVE";
        for (const kind of ["companies", "companies", "companies", "people", "people", "opportunities"] as const) this.add(kind, "SYSTEM");
        return data({ id: this.workspace.id, activationStatus: "ACTIVE" });
      case "getApiKeyRoles":
        if (!signedIn) return fail("Unauthenticated", "UNAUTHENTICATED");
        return data([{ id: ROLE_ID, label: "Admin" }]);
      case "createApiKey": {
        if (!signedIn) return fail("Unauthenticated", "UNAUTHENTICATED");
        const input = variables["input"] as { name: string; expiresAt: string; roleId?: string };
        if (input.roleId !== ROLE_ID) return fail("roleId must be a UUID", "BAD_USER_INPUT");
        const id = this.#uuid();
        this.keys.set(id, { id, expiresAt: input.expiresAt, roleId: input.roleId });
        return data({ id });
      }
      case "generateApiKeyToken": {
        if (!signedIn) return fail("Unauthenticated", "UNAUTHENTICATED");
        if (!this.keys.has(String(variables["apiKeyId"]))) return fail("API key not found", "NOT_FOUND");
        const key = this.#next("key");
        this.tokens.add(key);
        return data({ token: key });
      }
      default:
        return fail(`unknown field ${field}`, "GRAPHQL_VALIDATION_FAILED");
    }
  }

  private rest(req: Request, url: URL, token: string | null): Response {
    const [, , kind, id] = url.pathname.split("/");
    this.calls.push({ op: `${req.method} /rest/${kind ?? ""}${id === undefined ? "" : "/:id"}`, variables: Object.fromEntries(url.searchParams), token });
    if (token === null || !this.tokens.has(token)) return Response.json({ statusCode: 401, error: "UNAUTHENTICATED", messages: ["Invalid token"] }, { status: 401 });
    const list = kind === undefined ? undefined : this.records.get(kind);
    if (list === undefined) return Response.json({ statusCode: 404, error: "NotFoundException", messages: ["Unknown object"] }, { status: 404 });
    if (req.method === "GET" && id === undefined) {
      const after = url.searchParams.get("starting_after");
      const from = after === null ? 0 : list.findIndex((record) => record.id === after) + 1;
      const size = Math.min(this.pageSize, Number(url.searchParams.get("limit") ?? "60"));
      const page = list.slice(from, from + size);
      const end = page.at(-1)?.id ?? null;
      return Response.json({ data: { [kind as string]: page }, totalCount: list.length, pageInfo: { endCursor: end, hasNextPage: from + size < list.length } });
    }
    if (req.method === "DELETE" && id !== undefined) {
      const at = list.findIndex((record) => record.id === id);
      if (at < 0) return Response.json({ statusCode: 404, error: "NotFoundException", messages: ["Record not found"] }, { status: 404 });
      list.splice(at, 1);
      return Response.json({ data: { deleteRecord: { id } } });
    }
    return Response.json({ statusCode: 405, error: "MethodNotAllowed", messages: [] }, { status: 405 });
  }
}
