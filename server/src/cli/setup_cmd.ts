// `omzero setup …`: drives the setup API (`contract/setup-api.md`) from a terminal or an agent.

import { connect, PairingCode, type Profile, Profiles, Secret } from "../lib/profile/index.ts";
import { hostOf, save } from "./account.ts";
import { Client, request, resolve, usage } from "./client.ts";
import { bail } from "./errors.ts";
import { jsonText, sortKeys } from "../core/json.ts";
import { integerOf } from "./json.ts";
import { type Output, render } from "./render.ts";

/** Milliseconds between polls. */
const POLL = 2000;

export type SetupCommand =
  /** Reach a server in setup mode with the pairing code it printed, and save it as a profile */
  | { kind: "Pair"; code: string; profile?: string }
  /** Give the server its PostgreSQL connection string */
  | { kind: "Database"; dsn: string }
  /** Domain name for the server, or --skip to keep using its address */
  | { kind: "Domain"; value: DomainStep }
  /** Configure Google sign-in, or leave it for later with --skip */
  | { kind: "Sso"; value: Sso }
  /** Create the first admin; saves the returned API key in the profile */
  | { kind: "Admin"; name: string; email: string; password: string }
  /** Show the setup steps; with --wait, follow them until the server needs input or is done */
  | { kind: "Status"; wait: boolean; /** Seconds; 1800 by default. */ timeout: number }
  /** Run a failed step again; input steps wait for their input again */
  | { kind: "Retry"; step: string };

export interface Sso {
  googleClientId?: string;
  googleClientSecret?: string;
  skip: boolean;
}

export interface DomainStep {
  domain?: string;
  skip: boolean;
  /** Do not turn on Meetings at meet.<domain> when setup completes */
  noMeetings: boolean;
}

/** `DomainStep::body`: the step's body; Meetings is on unless turned off. */
export function domainStepBody(step: DomainStep): Record<string, unknown> {
  if (step.noMeetings) {
    return { domain: step.domain ?? null, meetings: false };
  }
  return { domain: step.domain ?? null };
}

export async function run(command: SetupCommand, output: Output): Promise<void> {
  switch (command.kind) {
    case "Pair":
      return pair(command.code, command.profile);
    case "Database":
      return post("/api/setup/database", { url: command.dsn }, output);
    case "Domain":
      return post("/api/setup/domain", domainStepBody(command.value), output);
    case "Sso": {
      const sso = command.value;
      let google: unknown;
      if (sso.googleClientId !== undefined && sso.googleClientSecret !== undefined) {
        google = { client_id: sso.googleClientId, client_secret: sso.googleClientSecret };
      } else if (sso.googleClientId !== undefined) {
        throw usage("--google-client-secret is required");
      } else {
        google = null;
      }
      return post("/api/setup/sso", { google }, output);
    }
    case "Admin":
      return admin(command.name, command.email, command.password);
    case "Status":
      return status(command.wait ? "UntilSettled" : "Once", command.timeout, output);
    case "Retry":
      return post("/api/setup/retry", { step: command.step }, output);
  }
}

async function pair(text: string, profile: string | undefined): Promise<void> {
  let code: PairingCode;
  try {
    code = PairingCode.parse(text);
  } catch (error) {
    throw usage(error instanceof Error ? error.message : String(error));
  }
  const connected = await connect(code);
  const name = profile ?? hostOf(connected.url);
  save(name, {
    url: connected.url,
    fingerprint: code.fingerprint,
    setupToken: new Secret(code.token),
  });
  process.stdout.write(`Paired with ${connected.url} as profile ${name}.\n`);
}

async function post(path: string, body: unknown, output: Output): Promise<void> {
  const client = await Client.loadFromEnv();
  const answer = await client.send(request("POST", path, body), "Setup");
  switch (output) {
    case "Json":
      process.stdout.write(`${render(answer, output)}\n`);
      break;
    case "Human":
      process.stdout.write("ok\n");
      break;
  }
}

async function admin(name: string, email: string, password: string): Promise<void> {
  const resolved = await resolve();
  const client = new Client({ ...resolved.profile });
  const answer = await client.send(
    request("POST", "/api/setup/admin", { name, email, password }),
    "Setup",
  );
  const field = (key: string): Secret | undefined => {
    const value = get(answer, key);
    return typeof value === "string" ? new Secret(value) : undefined;
  };
  const apiKey = field("api_key");
  if (apiKey === undefined) {
    throw new Error(`the answer has no api_key: ${jsonText(sortKeys(answer))}`);
  }
  const profiles = Profiles.load();
  const profile: Profile = { ...resolved.profile, apiKey };
  const session = field("session");
  if (session === undefined) {
    delete profile.session;
  } else {
    profile.session = session;
  }
  delete profile.setupToken;
  profiles.upsert(resolved.name, profile);
  profiles.save();
  process.stdout.write(`Admin ${email} created; the API key is saved in profile ${resolved.name}.\n`);
}

export type Wait = "Once" | "UntilSettled";

function isObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function get(value: unknown, key: string): unknown {
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

function str(value: unknown, key: string): string {
  const found = get(value, key);
  return typeof found === "string" ? found : "";
}

/** `Value::as_u64`: a non-negative integer (not a float), as a bigint. */
function asU64(value: unknown): bigint | undefined {
  const big = Object.is(value, -0) ? undefined : integerOf(value);
  return big !== undefined && big >= 0n && big <= 0xffff_ffff_ffff_ffffn ? big : undefined;
}

/** The server needs input, finished, or a step failed. */
export function settled(state: unknown): boolean {
  const needs = get(state, "needs");
  return (
    get(state, "done") === true ||
    (needs !== undefined && needs !== null) ||
    steps(state).some((step) => get(step, "status") === "failed")
  );
}

function steps(state: unknown): unknown[] {
  const found = get(state, "steps");
  return Array.isArray(found) ? found : [];
}

/** Overall progress: the mean of the steps' progress, 0 to 100. */
export function percent(state: unknown): number {
  const all = steps(state);
  let total = 0n;
  for (const step of all) {
    const progress = asU64(get(step, "progress")) ?? 0n;
    total += progress < 100n ? progress : 100n;
  }
  return all.length > 0 ? Number(total / BigInt(all.length)) : 0;
}

/** Rust `{:width}` on a string: pads with spaces to `width` chars. */
function pad(text: string, width: number): string {
  const chars = [...text].length;
  return chars >= width ? text : text + " ".repeat(width - chars);
}

export function describe(state: unknown): string {
  let headline: string;
  const needs = get(state, "needs");
  if (get(state, "done") === true) {
    headline = `Setup ${percent(state)}%, done`;
  } else if (typeof needs === "string") {
    headline = `Setup ${percent(state)}%, waiting for: ${needs} (omzero setup ${needs} …)`;
  } else {
    headline = `Setup ${percent(state)}%`;
  }
  const lines = steps(state).map((step) => {
    let glyph: string;
    switch (str(step, "status")) {
      case "done":
        glyph = "✓";
        break;
      case "running":
        glyph = "…";
        break;
      case "failed":
        glyph = "✗";
        break;
      default:
        glyph = "·";
    }
    const progress = String(asU64(get(step, "progress")) ?? 0n).padStart(3);
    const line = ` ${glyph} ${pad(str(step, "label"), 28)} ${progress}%  ${str(step, "detail")}`;
    return line.trimEnd();
  });
  return [headline, ...lines].join("\n");
}

/// What makes `--wait` print again: what is needed, whether setup is done, and each step's status and its progress
/// in tens. A detail that changes every second, such as the seconds of a running download, does not.
export function milestone(state: unknown): string {
  const each = steps(state).map((step) => {
    const progress = asU64(get(step, "progress")) ?? 0n;
    return `${str(step, "id")}:${str(step, "status")}:${progress / 10n}`;
  });
  return JSON.stringify([get(state, "needs") ?? null, get(state, "done") === true, each]);
}

async function status(wait: Wait, limit: number, output: Output): Promise<void> {
  const client = await Client.loadFromEnv();
  await follow(() => client.send(request("GET", "/api/setup/state", undefined), "Setup"), wait, limit, output);
}

/** The clock `follow` waits on: the real one, or one a test steps by hand. */
export interface Pace {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const REAL_PACE: Pace = { now: () => performance.now(), sleep: (ms) => Bun.sleep(ms) };

/** Polls `state` until it settles (or once): prints the first state and then each new milestone. */
export async function follow(
  state: () => Promise<unknown>,
  wait: Wait,
  limit: number,
  output: Output,
  pace: Pace = REAL_PACE,
): Promise<void> {
  const deadline = pace.now() + limit * 1000;
  let last: string | undefined;
  for (;;) {
    const answer = await state();
    const mark = milestone(answer);
    if (mark !== last) {
      process.stdout.write(`${output === "Json" ? jsonText(sortKeys(answer)) : describe(answer)}\n`);
      last = mark;
    }
    if (wait === "Once" || settled(answer)) {
      return;
    }
    if (pace.now() >= deadline) {
      bail(`setup did not settle within ${limit} seconds`);
    }
    await pace.sleep(POLL);
  }
}
