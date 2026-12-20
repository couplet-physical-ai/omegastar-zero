//! `/api/setup/*`: progress for anyone during setup, inputs for the holder of the setup token.
//!
//! The OpenAPI document of these operations (utoipa `SetupApi`: setup.state,
//! events, database, domain, sso, admin, retry) lives in the module's `openapi.ts`.

import { type Context, Hono } from "hono";
import { z } from "zod";

import {
  type Actor,
  actorOf,
  bool,
  Db,
  jsonBody,
  type OmzEnv,
  OmzError,
  serde,
  string,
} from "../../core/index.ts";
import { Dsn, prepare, refuseLoopback } from "./database.ts";
import { intoError, SetupError } from "./error.ts";
import { type Outcome, type Setup, Start, stepName } from "./machine.ts";
import * as peers from "./peers.ts";
import { saveDatabaseUrl } from "./serverfile.ts";
import { type Need, type SetupState, StepId } from "./state.ts";

/// axum's `KeepAlive::default()`: an empty comment after 15 s without an event.
const KEEP_ALIVE_MS = 15_000;
const KEEP_ALIVE = ":\n\n";

/// The routes of `/api/setup/*`, answering with the state of `setup`.
export function router(setup: Setup): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/setup/state", (c) => c.json(readState(setup, actorOf(c))));
  app.get("/api/setup/events", (c) => events(setup, actorOf(c)));
  app.post("/api/setup/database", (c) => handle(c, DatabaseInput, (actor, input) => database(setup, actor, input)));
  app.post("/api/setup/domain", (c) => handle(c, DomainInput, (actor, input) => chooseDomain(setup, actor, input)));
  app.post("/api/setup/sso", (c) => handle(c, SsoInput, (actor, input) => sso(setup, actor, input)));
  app.post("/api/setup/admin", (c) => handle(c, AdminInput, (actor, input) => admin(setup, actor, input)));
  app.post("/api/setup/retry", (c) => handle(c, RetryInput, (actor, input) => retry(setup, actor, input)));
  return app;
}

/// The request's client went away before its step ended.
class Gone extends Error {
  constructor() {
    super("the client went away");
    this.name = "Gone";
  }
}

/// The answer to a client that went away, which nobody reads (nginx's 499, "client closed request").
function gone(): Response {
  return new Response(null, { status: 499 });
}

/// Waits for `work` while the client of `signal` waits for the answer.
/// When the client goes away first, this throws `Gone` and `work` goes on to its end.
async function whileConnected<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop: (() => void) | undefined;
  const left = new Promise<never>((_, reject) => {
    stop = () => reject(new Gone());
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([work, left]);
  } finally {
    if (stop !== undefined) signal.removeEventListener("abort", stop);
  }
}

/// Axum extracts State, Actor, then `Json`. This helper runs `run` and answers 200 with its JSON.
/// `SetupError` maps through `From<SetupError> for Error`.
/// The `Actor` extractor is `Infallible`; an unknown caller is `Anonymous`.
/// Body rejections (415, 400, 422) precede handler checks (setup complete 409, anonymous 401, 403, …).
///
/// `run` holds the whole step, and the request's signal never reaches it.
/// So a client that goes away, such as a closed tab or Ctrl-C, never leaves a step running.
/// The step runs to its end and settles; only the answer is not written.
async function handle<S extends z.ZodType, T>(
  c: Context<OmzEnv>,
  schema: S,
  run: (actor: Actor, input: z.output<S>) => Promise<T>,
): Promise<Response> {
  const signal = c.req.raw.signal;
  const actor = actorOf(c);
  const input = await jsonBody(c, schema);
  if (signal.aborted) {
    return gone();
  }
  let answer: T;
  try {
    answer = await whileConnected(run(actor, input), signal);
  } catch (error) {
    if (error instanceof Gone) {
      return gone();
    }
    throw intoError(error);
  }
  return c.json(answer as object);
}

function authorize(setup: Setup, actor: Actor): void {
  if (setup.app().mode() === "ready") {
    throw OmzError.conflict("setup_complete", "setup is already complete");
  }
  switch (actor.kind()) {
    case "setup":
    case "local_root":
      return;
    case "anonymous":
      throw OmzError.unauthorized();
    case "user":
    case "api_key":
      throw OmzError.forbidden("setup");
  }
}

function stepOf(need: Need): StepId {
  switch (need) {
    case "database":
      return "database";
    case "domain":
      return "domain";
    case "sso":
      return "sso";
    case "admin":
      return "admin";
  }
}

/// Fails unless the server waits for `need` now, then marks its step running.
function startInput(setup: Setup, need: Need): void {
  const step = stepOf(need);
  if (setup.state().needs === need && setup.begin(step, Start.PendingOrFailed)) {
    return;
  }
  throw new SetupError({ kind: "WrongStep", step });
}

function expectNeed(setup: Setup, need: Need): void {
  if (setup.state().needs !== need) {
    throw new SetupError({ kind: "WrongStep", step: stepOf(need) });
  }
}

/// Read the setup progress (the `state` handler).
function readState(setup: Setup, actor: Actor): SetupState {
  return actor.kind() === "setup" ? setup.stateWithCode() : setup.state();
}

/// One server-sent event of axum's `Event::default().json_data(&state)`: `data: <json>` and a blank line.
function event(state: SetupState): string {
  return `data: ${JSON.stringify(state)}\n\n`;
}

/// Sends the current state first, then the latest state after each change.
/// A `watch` receiver coalesces changes that happen together.
/// Axum's default keep-alive comment is sent after 15 s without an event.
function stream(setup: Setup, actor: Actor): ReadableStream<Uint8Array> {
  const code = actor.kind() === "setup" ? setup.pairingCode() : undefined;
  const changes = setup.subscribe();
  const encoder = new TextEncoder();
  let first = true;
  let changed = false;
  let closed = false;
  let wake: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline = Date.now() + KEEP_ALIVE_MS;
  const stop = changes.subscribe(() => {
    changed = true;
    wake?.();
  });
  const send = (controller: ReadableStreamDefaultController<Uint8Array>, text: string) => {
    deadline = Date.now() + KEEP_ALIVE_MS;
    controller.enqueue(encoder.encode(text));
  };
  const current = (): SetupState => ({ ...changes.get(), pairing_code: code });
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (first) {
          first = false;
          changed = false;
          send(controller, event(current()));
          return;
        }
        if (!changed) {
          const due = await new Promise<boolean>((resolve) => {
            wake = () => resolve(false);
            timer = setTimeout(() => resolve(true), Math.max(0, deadline - Date.now()));
          });
          clearTimeout(timer);
          wake = undefined;
          if (closed) {
            return;
          }
          if (due && !changed) {
            send(controller, KEEP_ALIVE);
            return;
          }
        }
        changed = false;
        send(controller, event(current()));
      },
      cancel() {
        closed = true;
        stop();
        clearTimeout(timer);
        wake?.();
      },
    },
    { highWaterMark: 0 },
  );
}

/// Stream the setup progress as server-sent events.
function events(setup: Setup, actor: Actor): Response {
  return new Response(stream(setup, actor), {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
}

/// `#[derive(Deserialize)] #[serde(deny_unknown_fields)] struct DatabaseInput`.
export const DatabaseInput = serde(
  z
    .object({
      url: string().describe("`postgres://user:password@host:5432/database`"),
    })
    .strict(),
  { name: "DatabaseInput" },
);

/// Connect the database.
async function database(setup: Setup, actor: Actor, input: z.output<typeof DatabaseInput>): Promise<SetupState> {
  authorize(setup, actor);
  expectNeed(setup, "database");
  let dsn: Dsn;
  try {
    dsn = Dsn.parse(input.url);
  } catch (error) {
    throw SetupError.from(error).onField("url");
  }
  refuseLoopback(dsn, setup.app().config().runtime.podNetworkOrDefault());
  startInput(setup, "database");
  let outcome: Outcome;
  try {
    outcome = await connect(setup, dsn);
  } catch (error) {
    outcome = SetupError.from(error);
  }
  await setup.settle("database", outcome);
  if (outcome instanceof SetupError) {
    throw outcome.onField("url");
  }
  return setup.stateWithCode();
}

async function connect(setup: Setup, dsn: Dsn): Promise<string> {
  const detail = await prepare(dsn);
  if (setup.app().dbIfAttached() === undefined) {
    const db = await Db.connect(dsn.url);
    try {
      await setup.app().attachDb(db);
    } catch (error) {
      // Rust drops the pool it could not attach, which closes its connections.
      if (setup.app().dbIfAttached() !== db) void db.close(0).catch(() => {});
      throw error;
    }
  }
  saveDatabaseUrl(setup.configPath(), dsn.url);
  setup.setDsn(dsn);
  return detail;
}

/// `#[derive(Deserialize)] #[serde(deny_unknown_fields)] struct DomainInput`. Both fields are `Option`.
/// Missing fields and `null` values are `None`.
export const DomainInput = serde(
  z
    .object({
      domain: string()
        .nullish()
        .describe("A DNS name pointing at this server, or null to keep the address and pinned certificate."),
      meetings: bool()
        .nullish()
        .describe("Turn on Meetings at `meet.<domain>` when setup completes; default true. Ignored without a domain."),
    })
    .strict(),
  { name: "DomainInput" },
);

/// `str::len`: the length in UTF-8 bytes.
function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/// A lowercase DNS name of at least two labels whose last label is not numeric.
export function validDomain(text: string): string {
  const domain = text.trim().replace(/\.+$/, "").toLowerCase();
  const labels = domain.split(".");
  const labelOk = (label: string) => {
    const length = byteLength(label);
    return length >= 1 && length <= 63 && !label.startsWith("-") && !label.endsWith("-") && /^[A-Za-z0-9-]*$/.test(label);
  };
  const tld = labels.at(-1);
  const tldOk = tld !== undefined && /[A-Za-z]/.test(tld);
  if (labels.length >= 2 && byteLength(domain) <= 253 && labels.every(labelOk) && tldOk) {
    return domain;
  }
  throw new SetupError({
    kind: "Field",
    code: "invalid_domain",
    field: "domain",
    message: `${text.trim()} is not a domain name, such as work.example.com`,
  });
}

/// Choose a domain, or keep the address (the `domain` handler).
async function chooseDomain(setup: Setup, actor: Actor, input: z.output<typeof DomainInput>): Promise<SetupState> {
  authorize(setup, actor);
  expectNeed(setup, "domain");
  const text = input.domain ?? undefined;
  if (text === undefined) {
    startInput(setup, "domain");
    await setup.settle("domain", "skipped");
  } else {
    const chosen = validDomain(text);
    setup.wantMeetings(input.meetings ?? undefined);
    await setup.chooseDomain(chosen);
  }
  return setup.stateWithCode();
}

/// `#[derive(Deserialize)] #[serde(deny_unknown_fields)] struct GoogleInput`.
export const GoogleInput = serde(
  z
    .object({
      client_id: string(),
      client_secret: string(),
    })
    .strict(),
  { name: "GoogleInput" },
);

/// `#[derive(Deserialize)] #[serde(deny_unknown_fields)] struct SsoInput`: `google: Option<GoogleInput>`.
export const SsoInput = serde(
  z
    .object({
      google: GoogleInput.nullish(),
    })
    .strict(),
  { name: "SsoInput" },
);

/// Turn on Google sign-in, or skip.
async function sso(setup: Setup, actor: Actor, input: z.output<typeof SsoInput>): Promise<SetupState> {
  authorize(setup, actor);
  expectNeed(setup, "sso");
  const google = input.google ?? undefined;
  if (google !== undefined && setup.chosenDomain() === undefined) {
    throw new SetupError({ kind: "Invalid", code: "domain_required", message: "Google sign-in needs a domain" });
  }
  startInput(setup, "sso");
  let outcome: Outcome;
  if (google === undefined) {
    outcome = "skipped";
  } else {
    try {
      await peers.configureGoogle(setup.app(), google.client_id, google.client_secret);
      outcome = "Google sign-in on";
    } catch (error) {
      outcome = SetupError.from(error);
    }
  }
  await setup.settle("sso", outcome);
  if (outcome instanceof SetupError) {
    throw outcome;
  }
  return setup.stateWithCode();
}

/// `#[derive(Deserialize)] #[serde(deny_unknown_fields)] struct AdminInput`.
export const AdminInput = serde(
  z
    .object({
      name: string(),
      email: string(),
      password: string(),
    })
    .strict(),
  { name: "AdminInput" },
);

type AdminInput = z.output<typeof AdminInput>;

/// The first admin's credentials, shown once.
export interface AdminCreated {
  /// Personal API key for the CLI and agents.
  api_key: string;
  /// Session token, also usable as the `omz_session` cookie.
  session: string;
}

function invalidAdmin(code: string, field: string, message: string): SetupError {
  return new SetupError({ kind: "Field", code, field, message });
}

function checkAdmin(input: AdminInput): void {
  const invalid = invalidAdmin;
  if (input.name.trim() === "") {
    throw invalid("invalid_name", "name", "A name is required");
  }
  const email = input.email.trim();
  const at = email.indexOf("@");
  if (at === -1 || at === 0 || !email.slice(at + 1).includes(".")) {
    throw invalid("invalid_email", "email", "Enter an email address like name@example.org");
  }
  if ([...input.password].length < 8) {
    throw invalid("weak_password", "password", "Use at least 8 characters");
  }
}

async function createAdmin(setup: Setup, input: AdminInput): Promise<AdminCreated> {
  let keys: peers.AdminKeys;
  try {
    keys = await peers.createAdmin(setup.app(), input.name.trim(), input.email.trim().toLowerCase(), input.password);
  } catch (error) {
    throw SetupError.from(error);
  }
  await setup.complete();
  return { api_key: keys.apiKey, session: keys.session };
}

/// Create the first admin and finish setup.
async function admin(setup: Setup, actor: Actor, input: AdminInput): Promise<AdminCreated> {
  authorize(setup, actor);
  expectNeed(setup, "admin");
  checkAdmin(input);
  startInput(setup, "admin");
  let created: AdminCreated | undefined;
  let failure: SetupError | undefined;
  try {
    created = await createAdmin(setup, input);
  } catch (error) {
    failure = SetupError.from(error);
  }
  const detail = `admin ${input.email.trim()}`;
  await setup.settle("admin", failure ?? detail);
  if (failure !== undefined || created === undefined) {
    throw failure;
  }
  return created;
}

/// `StepId` as `RetryInput` reads it: a `rename_all = "snake_case"` enum of unit variants.
export const StepIdInput = serde(z.enum(StepId.ALL as unknown as [StepId, ...StepId[]]), { name: "StepId" });

/// `#[derive(Deserialize)] #[serde(deny_unknown_fields)] struct RetryInput`.
export const RetryInput = serde(
  z
    .object({
      step: StepIdInput,
    })
    .strict(),
  { name: "RetryInput" },
);

/// Run a failed step again.
async function retry(setup: Setup, actor: Actor, input: z.output<typeof RetryInput>): Promise<SetupState> {
  authorize(setup, actor);
  if (!setup.reset(input.step)) {
    throw OmzError.domain(
      409,
      "step_not_failed",
      `the ${stepName(input.step)} step has not failed`,
      "Only failed steps can be retried; read GET /api/setup/state.",
    );
  }
  setup.wake();
  return setup.stateWithCode();
}
