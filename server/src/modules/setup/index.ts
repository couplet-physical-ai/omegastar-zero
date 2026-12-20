//! Setup: the first-run state machine, pairing code, TLS, service containers and progress events.

import { Hono } from "hono";

import {
  type AppState,
  type Config,
  installCryptoProvider,
  type IpAddr,
  logger,
  Migrator,
  type ModuleSpec,
  type OmzEnv,
} from "../../core/index.ts";
import * as api from "./api.ts";
import * as driver from "./driver.ts";
import * as endpointsMod from "./endpoints.ts";
import * as hostMod from "./host.ts";
import * as hostnamesMod from "./hostnames.ts";
import * as machine from "./machine.ts";
import { type Parts, Setup } from "./machine.ts";
import { openapi } from "./openapi.ts";
import * as pairingMod from "./pairing.ts";
import { PairingCode } from "./pairing.ts";
import * as runtimeApi from "./runtime_api.ts";
import * as serverApi from "./server_api.ts";
import * as serverfileMod from "./serverfile.ts";
import * as tlsMod from "./tls.ts";
import type { ServerTls } from "./tls.ts";
import * as update from "./update/index.ts";
import * as upgrade from "./upgrade.ts";

export { type ClientHello, parseClientHello } from "./acme.ts";
export * as client from "./client.ts";
export * as domain from "./domain.ts";
// Flat names other modules imported from the crate root or `omz_setup::domain` (omz-meet: DomainService, BoxFuture).
export { addService, type DomainService, MEET } from "./domain.ts";
export { serveOnHost } from "./endpoints.ts";
export { type Entry, type Hostname, type HostnameView } from "./hostnames.ts";
export { CHAT_EXTERNAL_HOST } from "./driver.ts";
export * as endpoints from "./endpoints.ts";
export { SetupError } from "./error.ts";
export { setupToken } from "./files.ts";
export * as host from "./host.ts";
export { adoptListenStore } from "./update/index.ts";
export * as hostnames from "./hostnames.ts";
export * as localAdmin from "./local_admin.ts";
export { Setup } from "./machine.ts";
export * as pairing from "./pairing.ts";
export * as serverfile from "./serverfile.ts";
export * as services from "./services.ts";
export * as state from "./state.ts";
export * as tls from "./tls.ts";

const log = logger("omz_setup");

/// Migrations of this module, versions 9000 to 9999 (none yet).
export const MIGRATOR = Migrator.fromFiles({});

/// The running setup, which the routes reach since a module's routes come from a plain function.
let SETUP: Setup | undefined;

/// Name of the file in `data_dir` that holds the pairing code while setup runs.
export const PAIRING_FILE = "pairing.txt";

export function spec(): ModuleSpec {
  return {
    id: "setup",
    name: "Setup",
    defaultEnabled: true,
    migrations: MIGRATOR,
    routes: (_state: AppState) => {
      const setup = SETUP;
      if (setup === undefined) return new Hono<OmzEnv>();
      const app = api.router(setup.clone());
      app.route("/", serverApi.router(setup.clone()));
      app.route("/", runtimeApi.router(setup.clone()));
      app.route("/", update.router(setup.clone()));
      return app;
    },
    openapi,
  };
}

/// The running setup, once [`start`] made it.
export function running(): Setup | undefined {
  return SETUP;
}

/// What [`prepare`] found out before the server state exists.
export class Prepared {
  constructor(
    readonly configPath: string,
    readonly hosts: IpAddr[],
    readonly tls: ServerTls,
  ) {}

  fingerprint(): string {
    return this.tls.fingerprint();
  }

  serverConfig(): ReturnType<ServerTls["serverConfig"]> {
    return this.tls.serverConfig();
  }
}

/// Completes `config` with the bundled services and generated credentials (saved to `configPath`),
/// finds the server's addresses and prepares its certificate for them.
/// The public IP comes from [`host.PUBLIC_IP_ENV`], else a lookup.
export async function prepare(config: Config, configPath: string): Promise<[Config, Prepared]> {
  const value = process.env[hostMod.PUBLIC_IP_ENV];
  const publicIp = hostMod.PublicIp.fromEnv(value);
  return prepareFor(config, configPath, publicIp);
}

/// [`prepare`] with the way to find the public IP given.
export async function prepareFor(
  given: Config,
  configPath: string,
  publicIp: hostMod.PublicIp,
): Promise<[Config, Prepared]> {
  // Rust took the config by value; the caller's copy stays as it was.
  const config = given.clone();
  installCryptoProvider();
  await endpointsMod.resolve(config, configPath);
  serverfileMod.complete(config, configPath);
  const hosts = await hostMod.detect(publicIp, { remembered: hostMod.rememberedIn(config.dataDir) });
  const names = tlsMod.names(hosts);
  const tls = await tlsMod.createOrLoad(config, names);
  return [config, new Prepared(configPath, hosts, tls)];
}

/// Starts setup for `app`: loads its saved progress, writes the pairing code and, in setup mode,
/// starts the steps. With a domain configured, also starts its certificate.
export async function start(app: AppState, prepared: Prepared): Promise<Setup> {
  const config = app.config();
  const code = pairingCode(config, prepared);
  const parts: Parts = {
    app,
    configPath: prepared.configPath,
    address: prepared.hosts[0] ?? "127.0.0.1",
    hosts: prepared.hosts,
    pairingCode: PairingCode.encode(code),
    tls: prepared.tls,
    saved: await machine.load(app),
  };
  const setup = Setup.new(parts);
  setup.tls().resolver().setDomain(setup.currentDomain());
  await loadHostnames(setup);
  if (SETUP === undefined) {
    SETUP = setup.clone();
  } else {
    log.warn("setup was already started in this process");
  }
  spawn(update.schedule(setup.clone()));
  if (app.mode() === "setup") {
    await runSetup(setup, code);
  } else {
    spawn(upgrade.run(setup.clone()));
  }
  return setup;
}

/// `tokio::spawn` of a task nothing waits for: a failure is logged, never an unhandled rejection.
function spawn(task: Promise<unknown>): void {
  void task.catch((error: unknown) => {
    log.error("a setup task failed", { error: error instanceof Error ? error.message : String(error) });
  });
}

/// The service hosts from the database, once there is one.
export async function loadHostnames(setup: Setup): Promise<void> {
  if (setup.app().dbIfAttached() !== undefined) {
    try {
      setup.setHostnames(await hostnamesMod.list(setup.app()));
    } catch (error) {
      log.warn("cannot read the service hosts", { error: error instanceof Error ? error.message : String(error) });
    }
  }
}

async function runSetup(setup: Setup, code: PairingCode): Promise<void> {
  pairingMod.save(setup.app().config().dataDir, code);
  // The code holds the setup token, so it stays out of the log, which more people may read than `pairing.txt`.
  log.info("waiting for setup; `sudo omzero pair` prints the pairing code", { url: PairingCode.origin(code) });
  await setup.save();
  spawn(driver.run(setup.clone()));
}

/// The server's addresses, then loopback last so a client on the same machine can pair too.
function pairingCode(config: Config, prepared: Prepared): PairingCode {
  const hosts: string[] = [...prepared.hosts];
  const loopback = "127.0.0.1";
  if (!hosts.includes(loopback)) {
    hosts.push(loopback);
  }
  return {
    v: 1,
    h: hosts,
    p: config.listen.port,
    t: config.setupToken?.expose() ?? "",
    f: prepared.tls.fingerprint(),
  };
}
