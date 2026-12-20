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
import { Dsn, prepare } from "./database.ts";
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
  app.post("/api/setup/database", (c) =>
    handle(c, DatabaseInput, (actor, input, signal) => database(setup, actor, input, signal)),
  );
  app.post("/api/setup/domain", (c) =>
    handle(c, DomainInput, (actor, input, signal) => chooseDomain(setup, actor, input, signal)),
  );
  app.post("/api/setup/sso", (c) => handle(c, SsoInput, (actor, input, signal) => sso(setup, actor, input, signal)));
  app.post("/api/setup/admin", (c) =>
    handle(c, AdminInput, (actor, input, signal) => admin(setup, actor, input, signal)),
  );
  app.post("/api/setup/retry", (c) => handle(c, RetryInput, (actor, input) => retry(setup, actor, input)));
  return app;
}

/// The request's client went away and the handler stopped, as hyper drops the handler future of a closed
/// connection. Nobody reads the answer.
class Dropped extends Error {
  constructor() {
    super("the client went away");
    this.name = "Dropped";
  }
}

/// Stops the handler when its request was aborted: Rust's handler future is dropped at the await point it waits
/// on, so nothing after that await runs. Call it right after every await of an input step.
function stopIfDropped(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new Dropped();
  }
}

/// Axum extracts State, Actor, then `Json`. This helper runs `run` with the request's abort signal.
/// It answers 200 with JSON. `SetupError` maps through `From<SetupError> for Error`.
/// The `Actor` extractor is `Infallible`; an unknown caller is `Anonymous`.
/// Body rejections (415, 400, 422) precede handler checks (setup complete 409, anonymous 401, 403, …).
async function handle<S extends z.ZodType, T>(
  c: Context<OmzEnv>,
  schema: S,
  run: (actor: Actor, input: z.output<S>, signal: AbortSignal) => Promise<T>,
): Promise<Response> {
  const signal = c.req.raw.signal;
  const actor = actorOf(c);
  const input = await jsonBody(c, schema);
  let answer: T;
  try {
    stopIfDropped(signal);
    answer = await run(actor, input, signal);
  } catch (error) {
    if (error instanceof Dropped) {
      // The connection is gone, so this answer goes nowhere (nginx's 499, "client closed request").
      return new Response(null, { status: 499 });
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
///
/// When the request is aborted, the step stops where it waits and is not settled: it stays running, as Rust leaves
/// it when hyper drops the handler future.
async function database(
  setup: Setup,
  actor: Actor,
  input: z.output<typeof DatabaseInput>,
  signal: AbortSignal,
): Promise<SetupState> {
  authorize(setup, actor);
  expectNeed(setup, "database");
  let dsn: Dsn;
  try {
    dsn = Dsn.parse(input.url);
  } catch (error) {
    throw SetupError.from(error).onField("url");
  }
  startInput(setup, "database");
  let outcome: Outcome;
  try {
    outcome = await connect(setup, dsn, signal);
  } catch (error) {
    if (error instanceof Dropped) throw error;
    outcome = SetupError.from(error);
  }
  stopIfDropped(signal);
  await setup.settle("database", outcome);
  stopIfDropped(signal);
  if (outcome instanceof SetupError) {
    throw outcome.onField("url");
  }
  return setup.stateWithCode();
}

async function connect(setup: Setup, dsn: Dsn, signal: AbortSignal): Promise<string> {
  let detail: string;
  try {
    detail = await prepare(dsn, signal);
  } finally {
    stopIfDropped(signal);
  }
  if (setup.app().dbIfAttached() === undefined) {
    const db = await untilDropped(Db.connect(dsn.url), signal, (late) => void late.close(0).catch(() => {}));
    try {
      await setup.app().attachDb(db);
      stopIfDropped(signal);
    } catch (error) {
      // Rust drops the pool it could not attach (or whose future was dropped), which closes its connections.
      if (setup.app().dbIfAttached() !== db) void db.close(0).catch(() => {});
      throw error;
    }
  }
  saveDatabaseUrl(setup.configPath(), dsn.url);
  setup.setDsn(dsn);
  return detail;
}

/// Waits for `work` unless the request is aborted first.
/// An abort stops the handler at this await. A later result goes to `late`, where Rust would have dropped it.
async function untilDropped<T>(work: Promise<T>, signal: AbortSignal, late: (value: T) => void): Promise<T> {
  stopIfDropped(signal);
  let stop: (() => void) | undefined;
  const aborted = new Promise<"dropped">((resolve) => {
    stop = () => resolve("dropped");
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    const first = await Promise.race([work, aborted]);
    if (first === "dropped") {
      work.then(late, () => {});
      throw new Dropped();
    }
    return first;
  } finally {
    if (stop !== undefined) signal.removeEventListener("abort", stop);
  }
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
async function chooseDomain(
  setup: Setup,
  actor: Actor,
  input: z.output<typeof DomainInput>,
  signal: AbortSignal,
): Promise<SetupState> {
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
  stopIfDropped(signal);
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
///
/// When the request is aborted while Google sign-in is being set up, the step is not settled and stays running,
/// as Rust leaves it when hyper drops the handler future.
async function sso(
  setup: Setup,
  actor: Actor,
  input: z.output<typeof SsoInput>,
  signal: AbortSignal,
): Promise<SetupState> {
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
    stopIfDropped(signal);
  }
  await setup.settle("sso", outcome);
  stopIfDropped(signal);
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

async function createAdmin(setup: Setup, input: AdminInput, signal: AbortSignal): Promise<AdminCreated> {
  let keys: peers.AdminKeys;
  try {
    keys = await peers.createAdmin(setup.app(), input.name.trim(), input.email.trim().toLowerCase(), input.password);
  } catch (error) {
    stopIfDropped(signal);
    throw SetupError.from(error);
  }
  stopIfDropped(signal);
  try {
    await setup.complete();
  } finally {
    stopIfDropped(signal);
  }
  return { api_key: keys.apiKey, session: keys.session };
}

/// Create the first admin and finish setup.
///
/// When the request is aborted while the admin is being created, the step is not settled and stays running, as
/// Rust leaves it when hyper drops the handler future.
async function admin(setup: Setup, actor: Actor, input: AdminInput, signal: AbortSignal): Promise<AdminCreated> {
  authorize(setup, actor);
  expectNeed(setup, "admin");
  checkAdmin(input);
  startInput(setup, "admin");
  let created: AdminCreated | undefined;
  let failure: SetupError | undefined;
  try {
    created = await createAdmin(setup, input, signal);
  } catch (error) {
    if (error instanceof Dropped) throw error;
    failure = SetupError.from(error);
  }
  const detail = `admin ${input.email.trim()}`;
  await setup.settle("admin", failure ?? detail);
  stopIfDropped(signal);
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
