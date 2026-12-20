//! The setup state machine: step statuses, their persistence, and change notifications.

import { unlinkSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import {
  type AppState,
  type Db,
  dbg,
  fromStr,
  fromValue,
  type IpAddr,
  logger,
  serde,
  settings,
  SETUP_COMPLETE,
  string,
  Watch,
  type Watchable,
} from "../../core/index.ts";
import { Dsn } from "./database.ts";
import { Apply, switchServices, Wanted } from "./domain.ts";
import { SetupError } from "./error.ts";
import { readText, writePrivate } from "./files.ts";
import * as hostnames from "./hostnames.ts";
import type { Entry, HostCert, HostnameView, Registry } from "./hostnames.ts";
import * as pairing from "./pairing.ts";
import { Secrets } from "./serverfile.ts";
import { Public, type ServiceEnv } from "./services.ts";
import { SetupState, Step, StepId, StepSchema } from "./state.ts";
import { type ServerTls, toRfc3339 } from "./tls.ts";

const log = logger("omz_setup::machine");

/// Settings key of the saved setup state once the database exists.
export const STATE_KEY = "setup.state";
const STATE_FILE = "setup.json";

/// What survives a restart: step statuses and the domain given.
/// The serde shape of `setup.json` and the `setup.state` setting: `{"steps": […], "domain": "…" | null}`.
export interface Saved {
  steps: Step[];
  /// `#[serde(default)]`: absent reads as none; written as `null` when none.
  domain?: string | null;
}

/// Rust's `impl Saved`: `Saved.default()`, `Saved.normalized(saved, database)`, and the serde reader and writer.
export const Saved = {
  /// `Saved::default()`: no steps, no domain.
  default(): Saved {
    return { steps: [], domain: null };
  },

  /// Every step once, in order. Steps cut short by a restart run again, as do failed background steps.
  /// Without a database every step after `images` starts over: what they did lives in the database or was built
  /// on it, as a `setup.json` left by an earlier install says.
  normalized(saved: Saved, database: Database): Saved {
    const steps = StepId.ALL.map((id, index) => {
      const found = saved.steps.find((step) => step.id === id);
      const lostDatabase = database === Database.Missing && index > StepId.ALL.indexOf("images");
      if (found === undefined || lostDatabase) return Step.new(id);
      const step: Step = { ...found, label: StepId.label(id) };
      const interrupted = step.status === "running";
      const retried = step.status === "failed" && RETRIED.includes(id);
      if (interrupted || retried) {
        step.status = "pending";
      }
      return step;
    });
    return { steps, domain: saved.domain ?? null };
  },

  /// The serde JSON value, field for field: `{"steps": [...], "domain": ...}`.
  toJson(saved: Saved): { steps: Step[]; domain: string | null } {
    return {
      steps: saved.steps.map((step) => ({
        id: step.id,
        label: step.label,
        status: step.status,
        progress: step.progress,
        detail: step.detail,
      })),
      domain: saved.domain ?? null,
    };
  },

  /// `serde_json::from_str::<Saved>(text)`, for `setup.json`: throws when `text` is not what serde accepts.
  fromStr(text: string): Saved {
    return fromStr(SavedSchema, text);
  },

  /// `serde_json::from_value::<Saved>(value)`, what `settings::get::<Saved>` reads the `setup.state` setting with:
  /// `progress` is a `u8`, so a stored `50.0` fails (`invalid type: floating point \`50.0\`, expected u8`, no
  /// line or column).
  parse(value: unknown): Saved {
    return fromValue(SavedSchema, value);
  },
};

/// The background steps a restart runs again after a failure.
const RETRIED: readonly StepId[] = [
  "images",
  "keycloak",
  "vaultwarden",
  "zulip",
  "identity",
  "passwords",
  "chat",
  "domain",
];

/// `#[derive(Deserialize)] struct Saved`, `domain` with `#[serde(default)]`.
const SavedSchema = serde(
  z.object({ steps: z.array(StepSchema), domain: serde(string().nullish(), { default: true }) }),
  { name: "Saved" },
).transform((saved): Saved => ({ steps: saved.steps, domain: saved.domain ?? null }));

/// Whether the server has its database, which a done database step needs.
export const Database = {
  Attached: "Attached",
  Missing: "Missing",
} as const;
export type Database = (typeof Database)[keyof typeof Database];

/// Which statuses a step may start from.
export const Start = {
  /// Background steps: a failure waits for `POST /api/setup/retry`.
  Pending: "Pending",
  /// Steps a person starts by sending input, again after a failure.
  PendingOrFailed: "PendingOrFailed",
} as const;
export type Start = (typeof Start)[keyof typeof Start];

/// How a step ended, for [`Setup.settle`]: its detail (`Ok(&str)`), or the failure (`Err(&SetupError)`).
export type Outcome = string | SetupError;

/// Parts of [`Setup`] fixed at start.
export interface Parts {
  app: AppState;
  configPath: string;
  address: IpAddr;
  /// Every address of the server, the public one first.
  hosts: IpAddr[];
  pairingCode: string;
  tls: ServerTls;
  saved: Saved;
}

/// Rust's `Debug` of a `StepId` (`Images`, `Database`, …), as logs and messages print it.
export function stepName(id: StepId): string {
  return id.charAt(0).toUpperCase() + id.slice(1);
}

function copySteps(steps: readonly Step[]): Step[] {
  return steps.map((step) => ({ ...step }));
}

function copyState(state: SetupState): SetupState {
  return { ...state, steps: copySteps(state.steps) };
}

function sameState(left: SetupState, right: SetupState): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/// The running setup: shared by the driver task and the HTTP handlers.
export class Setup {
  readonly #app: AppState;
  readonly #configPath: string;
  readonly #address: IpAddr;
  readonly #hosts: IpAddr[];
  readonly #pairingCode: string;
  readonly #tls: ServerTls;
  #saved: Saved;
  readonly #hostnames: Registry;
  readonly #apply: Apply;
  /// Whether setup turns Meetings on with the domain; on unless the domain step said otherwise.
  #meetings: boolean | undefined = undefined;
  #dsn: Dsn | undefined;
  readonly #changes: Watch<SetupState>;
  readonly #domain: Watch<string | undefined>;
  /// Wake-ups for the driver, its `tokio::sync::Notify`: a count the driver waits to see change.
  /// Wake-ups that come while the driver works leave one pending wake-up, as Notify's permit did.
  readonly #wakes = new Watch(0);
  #seenWakes = 0;
  /// Images on the node since this start: a service starts once its own images are here.
  readonly #present = new Set<string>();

  constructor(parts: Parts) {
    const url = parts.app.config().databaseUrl;
    let dsn: Dsn | undefined;
    if (url !== undefined) {
      try {
        dsn = Dsn.parse(url.expose());
      } catch {
        dsn = undefined;
      }
    }
    const domain = parts.saved.domain ?? parts.app.config().domain ?? undefined;
    const state = SetupState.fromSteps(copySteps(parts.saved.steps));
    this.#app = parts.app;
    this.#configPath = parts.configPath;
    this.#address = parts.address;
    this.#hosts = [...parts.hosts];
    this.#pairingCode = parts.pairingCode;
    this.#tls = parts.tls;
    this.#saved = { steps: copySteps(parts.saved.steps), domain: parts.saved.domain ?? null };
    this.#hostnames = new hostnames.Registry();
    this.#apply = new Apply();
    this.#dsn = dsn;
    this.#changes = new Watch(state);
    this.#domain = new Watch<string | undefined>(domain);
  }

  /// `Setup::new(parts)`.
  static new(parts: Parts): Setup {
    return new Setup(parts);
  }

  /// The same setup: `Setup` is a shared handle, as the Rust `Clone` of its `Arc`.
  clone(): Setup {
    return this;
  }

  app(): AppState {
    return this.#app;
  }

  configPath(): string {
    return this.#configPath;
  }

  pairingCode(): string {
    return this.#pairingCode;
  }

  tls(): ServerTls {
    return this.#tls;
  }

  /// The progress object, without the pairing code.
  state(): SetupState {
    return copyState(this.#changes.get());
  }

  /// The progress object with the pairing code, for callers holding the setup token.
  stateWithCode(): SetupState {
    return { ...this.state(), pairing_code: this.#pairingCode };
  }

  /// The progress object as it changes, for the events stream.
  subscribe(): Watchable<SetupState> {
    return this.#changes;
  }

  /// The domain once one is chosen; the server listens on 443 from then on.
  domain(): Watchable<string | undefined> {
    return this.#domain;
  }

  /// The domain the server answers to now.
  currentDomain(): string | undefined {
    return this.#domain.get();
  }

  /// The server's main address: the public IP when it was found.
  address(): IpAddr {
    return this.#address;
  }

  /// Every address of the server, the public one first.
  hosts(): IpAddr[] {
    return this.#hosts;
  }

  /// Sets or clears the domain after setup: the saved state, the certificates and the 443 listener follow.
  async changeDomain(domain: string | undefined): Promise<void> {
    this.#update((saved) => {
      saved.domain = domain ?? null;
    });
    await this.save();
    this.tls().resolver().setDomain(domain);
    this.#domain.send(domain);
  }

  /// What the setup domain step said about Meetings.
  wantMeetings(meetings: boolean | undefined): void {
    this.#meetings = meetings;
  }

  apply(): Apply {
    return this.#apply;
  }

  /// The service hosts that routing reads.
  hostnames(): Registry {
    return this.#hostnames;
  }

  /// Routes and certificates follow a changed registry.
  setHostnames(entries: Entry[]): void {
    const prefixes = entries.map((entry) => entry.prefix);
    this.#hostnames.replace(entries);
    this.tls().resolver().setPrefixes(prefixes);
  }

  hostnameView(entry: Entry): HostnameView {
    const domain = this.currentDomain();
    const resolver = this.tls().resolver();
    return hostnames.view(entry, domain, this.address(), (name: string): HostCert => {
      const state = resolver.nameCert(name);
      const certificate = state.certificate;
      return {
        status: state.status,
        not_after:
          certificate !== undefined && certificate !== null && state.status !== "issuing"
            ? toRfc3339(certificate.not_after)
            : null,
      };
    });
  }

  hostnameViews(): HostnameView[] {
    return this.hostnames()
      .entries()
      .map((entry) => this.hostnameView(entry));
  }

  chosenDomain(): string | undefined {
    return this.#saved.domain ?? undefined;
  }

  public(): Public {
    const domain = this.#domain.get();
    return Public.new(domain, this.#address, this.app().config().listen.port);
  }

  setDsn(dsn: Dsn): void {
    this.#dsn = dsn;
  }

  /// What the containers are configured with; fails before the database is known.
  serviceEnv(): ServiceEnv {
    const config = this.app().config();
    const missing = notConfigured;
    const dsn = this.#dsn;
    if (dsn === undefined) {
      throw missing("the database");
    }
    const secrets = Secrets.loadOrCreate(config.dataDir);
    const keycloakAdmin = config.keycloak.adminPassword;
    if (keycloakAdmin === undefined) {
      throw missing("keycloak.admin_password");
    }
    const vaultToken = config.vault.adminPassword;
    if (vaultToken === undefined) {
      throw missing("vault.admin_password");
    }
    return {
      dsn,
      secrets,
      keycloakAdmin,
      vaultToken,
      public: this.public(),
      push: [],
    };
  }

  #update(change: (saved: Saved) => void): void {
    change(this.#saved);
    const state = SetupState.fromSteps(copySteps(this.#saved.steps));
    if (!sameState(this.#changes.get(), state)) {
      this.#changes.send(state);
    }
  }

  #stepMut(saved: Saved, id: StepId): Step | undefined {
    return saved.steps.find((step) => step.id === id);
  }

  /// Marks `id` running when its status allows `allowed`; false means another run owns it or it is done.
  begin(id: StepId, allowed: Start): boolean {
    let started = false;
    this.#update((saved) => {
      const step = this.#stepMut(saved, id);
      if (
        step !== undefined &&
        (step.status === "pending" || (allowed === Start.PendingOrFailed && step.status === "failed"))
      ) {
        step.status = "running";
        step.progress = 0;
        step.detail = "";
        started = true;
      }
    });
    return started;
  }

  progress(id: StepId, progress: number, detail: string): void {
    this.#update((saved) => {
      const step = this.#stepMut(saved, id);
      if (step !== undefined) {
        step.progress = Math.min(progress, 100);
        step.detail = detail;
      }
    });
  }

  /// Ends a step with its outcome (the detail, or the failure), saves the state and wakes the driver.
  async settle(id: StepId, outcome: Outcome): Promise<void> {
    const failure = typeof outcome === "string" ? undefined : SetupError.from(outcome);
    this.#update((saved) => {
      const step = this.#stepMut(saved, id);
      if (step !== undefined) {
        if (failure === undefined) {
          step.status = "done";
          step.progress = 100;
          step.detail = outcome as string;
        } else {
          step.status = "failed";
          step.detail = failure.advised();
        }
      }
    });
    logOutcome(id, typeof outcome === "string" ? outcome : undefined, failure);
    await this.save();
    this.wake();
  }

  /// Puts a failed step back to pending so it runs again.
  reset(id: StepId): boolean {
    let reset = false;
    this.#update((saved) => {
      const step = this.#stepMut(saved, id);
      if (step !== undefined && step.status === "failed") {
        step.status = "pending";
        reset = true;
      }
    });
    return reset;
  }

  async chooseDomain(domain: string): Promise<void> {
    this.#update((saved) => {
      saved.domain = domain;
      const step = this.#stepMut(saved, "domain");
      if (step !== undefined) {
        step.status = "pending";
        step.detail = "";
      }
    });
    await this.save();
    this.wake();
  }

  announceDomain(domain: string): void {
    this.#domain.send(domain);
  }

  /// Notes that `image` is on the node, or left for the node to pull, and wakes the driver.
  imagePresent(image: string): void {
    this.#present.add(image);
    this.wake();
  }

  /// The images on the node since this start.
  presentImages(): ReadonlySet<string> {
    return new Set(this.#present);
  }

  wake(): void {
    this.#wakes.send(this.#wakes.get() + 1);
  }

  async woken(): Promise<void> {
    await this.#wakes.waitFor((count) => count !== this.#seenWakes);
    this.#seenWakes = this.#wakes.get();
  }

  /// Writes `setup.json`, and the `setup.state` setting once the database exists.
  async save(): Promise<void> {
    const saved = Saved.toJson(this.#saved);
    const file = join(this.app().config().dataDir, STATE_FILE);
    let inFile: SetupError | undefined;
    try {
      saveFile(file, saved);
    } catch (error) {
      inFile = SetupError.from(error);
    }
    let inDb: SetupError | undefined;
    const db = attached(this.app());
    if (db !== undefined) {
      try {
        await settings.set(db.pool(), STATE_KEY, saved);
      } catch (error) {
        inDb = SetupError.from(error);
      }
    }
    for (const error of [inFile, inDb]) {
      if (error !== undefined) {
        log.warn("cannot save the setup state", { error: error.chain() });
      }
    }
  }

  /// Marks setup complete, switches to ready mode, and removes the pairing code file because its token is invalid.
  async complete(): Promise<void> {
    try {
      await settings.set(this.app().db().pool(), SETUP_COMPLETE, true);
    } catch (error) {
      throw SetupError.from(error);
    }
    this.app().setMode("ready");
    if (this.currentDomain() !== undefined) {
      switchServices(this, Wanted.meetings(this.#meetings, true));
    }
    const file = pairing.path(this.app().config().dataDir);
    try {
      unlinkSync(file);
    } catch (error) {
      log.warn("cannot remove the pairing code file", { error, path: file });
    }
  }
}

function notConfigured(what: string): SetupError {
  return new SetupError({ kind: "Invalid", code: "setup_incomplete", message: `${what} is not configured yet` });
}

/// The database, or `undefined` before setup attached one (`app.db()` failing with `NotReady`).
function attached(app: AppState): Db | undefined {
  try {
    return app.db();
  } catch {
    return undefined;
  }
}

function logOutcome(id: StepId, detail: string | undefined, failure: SetupError | undefined): void {
  log.info("setup step finished", {
    step: stepName(id),
    detail: detail === undefined ? undefined : dbg(detail),
    error: failure === undefined ? undefined : dbg(failure.chain()),
  });
}

function saveFile(file: string, saved: { steps: Step[]; domain: string | null }): void {
  let json: string;
  try {
    json = JSON.stringify(saved, null, 2);
  } catch (source) {
    throw new SetupError({ kind: "Json", path: file, source });
  }
  writePrivate(file, new TextEncoder().encode(json));
}

/// The saved state: from the database when it has one, else from `setup.json`, else fresh.
export async function load(app: AppState): Promise<Saved> {
  let fromDb: Saved | undefined;
  const db = attached(app);
  if (db !== undefined) {
    try {
      fromDb = await settings.get(db.pool(), STATE_KEY, SavedSchema);
    } catch (error) {
      log.warn("cannot read the saved setup state", { error: error instanceof Error ? error.message : String(error) });
      fromDb = undefined;
    }
  }
  let saved = fromDb;
  if (saved === undefined) {
    const file = join(app.config().dataDir, STATE_FILE);
    try {
      saved = Saved.fromStr(readText(file));
    } catch {
      saved = undefined;
    }
  }
  const database = attached(app) === undefined ? Database.Missing : Database.Attached;
  return Saved.normalized(saved ?? Saved.default(), database);
}
