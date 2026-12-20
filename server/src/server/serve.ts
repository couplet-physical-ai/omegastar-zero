//! `omzero serve`: HTTPS on `config.listen` until SIGINT or SIGTERM, then a graceful drain.
//! Setup completes the configuration first. While a domain is set the server also serves on 443, each service
//! host has its own port, and the service modules reach the daemon over plain HTTP on the loopback.

import type { AppState } from "../core/index.ts";
import { Config, logger, SocketAddr } from "../core/index.ts";
import { start as startDocs } from "../modules/docs/index.ts";
import { stop as stopDriveLive } from "../modules/drive/rooms/index.ts";
import { start as startErp } from "../modules/erp/index.ts";
import { prepare as prepareMcp } from "../modules/mcp/index.ts";
import { serveBouncer, stop as stopNotify } from "../modules/notify/index.ts";
import { start as startPlatform } from "../modules/platform/index.ts";
import { start as startProxmox } from "../modules/proxmox/index.ts";
import { internalAddrs, start as startServices } from "../modules/services/index.ts";
import {
  adoptListenStore,
  hostnames,
  localAdmin,
  parseClientHello,
  type Prepared,
  prepare,
  type Setup,
  start as startSetup,
} from "../modules/setup/index.ts";
import { start as startSign } from "../modules/sign/index.ts";
import { start as startDrive } from "../modules/drive/index.ts";
import { start as startCrm } from "../modules/crm/install.ts";
import { start as startTasks } from "../modules/tasks/index.ts";
import { probeEarly } from "./api.ts";
import { boot } from "./index.ts";
import {
  closeEarly,
  closeUnclaimedSockets,
  drainOn,
  layered,
  listenEarly,
  serveDomain,
  serveHostnames,
  serveInternal,
  serveOn,
  SHUTDOWN_GRACE_MS,
  shutdownSignals,
  storeListeners,
  type Tls,
} from "./listen.ts";
import { router } from "./router.ts";

const log = logger("omz_server");

/// Which step of serving failed.
export type ServeErrorKind = "core" | "setup" | "signals" | "listen";

/// Why the server could not serve.
export class ServeError extends Error {
  override name = "ServeError";
  readonly kind: ServeErrorKind;
  /// The address that could not be served, for `listen`.
  readonly addr: SocketAddr | undefined;

  private constructor(kind: ServeErrorKind, message: string, cause: unknown, addr?: SocketAddr) {
    super(message, { cause });
    this.kind = kind;
    this.addr = addr;
  }

  /// A core error, shown as it is (`#[error(transparent)]`).
  static core(error: unknown): ServeError {
    return error instanceof ServeError ? error : new ServeError("core", display(error), error);
  }

  /// `setup failed`.
  static setup(error: unknown): ServeError {
    return error instanceof ServeError ? error : new ServeError("setup", "setup failed", error);
  }

  /// `cannot listen for shutdown signals`.
  static signals(error: unknown): ServeError {
    return new ServeError("signals", "cannot listen for shutdown signals", error);
  }

  /// `cannot serve on <addr>`.
  static listen(addr: SocketAddr, error: unknown): ServeError {
    return new ServeError("listen", `cannot serve on ${addr.toString()}`, error, addr);
  }

  /// The message and every cause's, joined by `: `, as anyhow's `{:#}` prints them.
  chain(): string {
    if (this.kind === "core") return errorChain(this.cause);
    return this.cause === undefined ? this.message : `${this.message}: ${errorChain(this.cause)}`;
  }
}

/// `error` and its causes, joined by `: ` as anyhow's `{:#}` prints a chain. An error with a `chain()` of its own
/// (setup's errors) prints that.
export function errorChain(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current !== undefined && current !== null && depth < 32; depth += 1) {
    const chain = (current as { chain?: unknown }).chain;
    if (typeof chain === "function") {
      parts.push(String((chain as () => unknown).call(current)));
      break;
    }
    parts.push(display(current));
    current = current instanceof Error ? current.cause : undefined;
  }
  return parts.join(": ");
}

/// One error's own text: the runtime's message.
function display(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/// What tests change about [`serve`].
export interface ServeOptions {
  /// Drains when this resolves, instead of on SIGTERM or SIGINT.
  stop?: Promise<void>;
}

/// Serves HTTPS on `config.listen` until SIGINT or SIGTERM, then drains connections.
/// Setup completes `config` and saves what it adds to `configPath`. While a domain is set, also serves
/// on 443; each service host has its own port too.
export async function serve(config: Config, configPath: string, options: ServeOptions = {}): Promise<void> {
  const listen = config.listen;
  // The port first: while the server boots, connections wait instead of being refused.
  await listenEarly(listen);
  let prepared: Prepared;
  let tls: Tls;
  try {
    [config, prepared] = await prepare(config, configPath);
    localAdmin.rotate(config.dataDir);
    tls = { resolver: prepared.serverConfig().resolver, parseClientHello };
  } catch (error) {
    closeEarly();
    throw ServeError.setup(error);
  }
  const fingerprint = prepared.fingerprint();
  let signals: ReturnType<typeof shutdownSignals> | undefined;
  let trigger: Promise<void>;
  if (options.stop === undefined) {
    try {
      signals = shutdownSignals();
    } catch (error) {
      closeEarly();
      throw ServeError.signals(error);
    }
    trigger = signals.received;
  } else {
    trigger = options.stop;
  }
  const { handle, stopping } = drainOn(trigger);
  try {
    let state: AppState;
    try {
      state = await boot(config);
    } catch (error) {
      throw ServeError.core(error);
    }
    // Long polls such as chat's end when the drain starts, so they do not hold the stop for the grace.
    void trigger.then(() => state.startDrain());
    let setup: Setup;
    try {
      setup = await startSetup(state, prepared);
    } catch (error) {
      throw ServeError.setup(error);
    }
    // The first round of service probes starts now, so the first `/healthz` calls do not wait for it.
    probeEarly(state);
    // systemd keeps the listening sockets across restarts once its drop-in is in place.
    void adoptListenStore()
      .then((ready) => (ready ? storeListeners() : undefined))
      .catch((error: unknown) => log.warn("cannot keep the listening sockets", { error: errorChain(error) }));
    void Promise.resolve()
      .then(() => serveBouncer(state))
      .catch((error: unknown) => log.warn("the push bouncer failed", { error: errorChain(error) }));
    log.info("serving", { listen: listen.toString(), fingerprint, mode: debugMode(state.mode()) });
    startServices(state);
    startPlatform(state);
    const internal: SocketAddr[] = internalAddrs(state.config());
    startTasks(state);
    startProxmox(state);
    startErp(state, setup);
    startSign(state, setup);
    startBuiltIn(state, "drive", () => startDrive(state, setup));
    startBuiltIn(state, "crm", () => startCrm(state));
    const docs = startDocs(state);
    // The drain stops docs and Drive's live files after the last ordinary request and before the WebSockets close, as
    // v0.2.5 did for docs. Each socket then gets the final stored count before its 1001. The two stop side by side.
    let liveStopped: Promise<void> | undefined;
    const stopLive = (): Promise<void> => (liveStopped ??= Promise.all([docs.stop(), stopDriveLive(state)]).then(() => undefined));
    handle.beforeSocketsClose(stopLive);
    // Pushes still on their way get a short grace, then are cancelled, before the pool closes.
    handle.beforeSocketsClose(() => stopNotify(state));
    const app = router(state);
    for (const addr of internal) void serveInternal(app, handle, addr);
    const front = layered(app, hostnames.front(setup));
    const upgradeHeaders = (): Record<string, string> => publicUrl(setup);
    void serveDomain(setup.domain(), front, tls, stopping, { upgradeHeaders, main: handle });
    void serveHostnames(setup.hostnames(), (service) => hostnames.portApp(setup, service), tls, stopping, { main: handle });
    let served: ServeError | undefined;
    let described: ReturnType<typeof describeLater> | undefined;
    try {
      // Inherited sockets no listener took by now are for ports that went away.
      setTimeout(() => void closeUnclaimedSockets(), 5_000).unref();
      const serving = serveOn(listen, front, { tls, handle, upgradeHeaders });
      // The port takes requests first, and the connections that waited through a restart are answered first.
      // The API description and the MCP catalog are built a little later, a module at a time.
      described = describeLater(state);
      await serving;
      // The other listeners drain on their own: the internal ports, 443 and the service host ports. One may still
      // be answering a connection it accepted just before the drain. `handle.shutdown()` below would cut it.
      await handle.ended(SHUTDOWN_GRACE_MS);
    } catch (error) {
      served = ServeError.listen(listen, error);
    }
    described?.cancel();
    await stopLive();
    if (served !== undefined) throw served;
  } finally {
    // The Rust process ended here, and every listener with it.
    signals?.remove();
    stopping.send(true);
    handle.shutdown();
    // A start that failed before the listener took the port frees it.
    closeEarly();
  }
}

/// `omzero serve --config <path>`: loads the configuration and serves. Answers the exit code: 0 after a clean
/// drain, 1 when the configuration does not load or serving fails (with `error: …` on stderr).
export async function serveCommand(configPath: string): Promise<number> {
  let config: Config;
  try {
    config = Config.load(configPath);
  } catch (error) {
    process.stderr.write(`error: loading ${configPath}: ${errorChain(error)}\n`);
    return 1;
  }
  try {
    await serve(config, configPath);
  } catch (error) {
    process.stderr.write(`error: ${errorChain(error)}\n`);
    return 1;
  }
  return 0;
}

/// Runs `start`, the start of built-in module `id`, now; or when it wakes, while it is dormant
/// (`AppState.setDormant`). Expenses and audit have no start of their own.
export function startBuiltIn(state: AppState, id: string, start: () => void): void {
  if (state.isDormant(id)) state.onWake(id, start);
  else start();
}

/// How long after the port takes requests the API description and the MCP catalog are built.
/// The build holds the thread for about 300 ms in all. Right after a restart, it slowed the answers to the connections
/// that waited, by 100 to 200 ms. A caller that needs the description sooner builds it at once.
export const DESCRIBE_AFTER_MS = 2_000;

/// Builds the API description and the MCP catalog `afterMs` from now ([`prepareDescription`]).
/// `built` resolves once that build ended, or when `cancel` came first. `cancel` stops a build that has not started.
export function describeLater(state: AppState, afterMs = DESCRIBE_AFTER_MS): { built: Promise<void>; cancel: () => void } {
  const { promise: built, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(() => void prepareDescription(state).then(resolve), afterMs);
  timer.unref();
  const cancel = (): void => {
    clearTimeout(timer);
    resolve();
  };
  return { built, cancel };
}

/// Builds the merged API description and the MCP catalog.
/// The first `/mcp` call and `/api/openapi.json` find them built, or wait for this build.
/// Waiting requests run between modules: in one go, the build held the thread 200 to 300 ms, and before the bind it
/// made every start that much longer.
/// A failure is left to the first call.
export async function prepareDescription(state: AppState): Promise<void> {
  try {
    await prepareMcp(state);
  } catch (error) {
    log.debug("the API description is built on first use", { error: errorChain(error) });
  }
}

/// What the hostnames front adds to the main router's answers, for the `101`s Bun writes itself: the server's
/// address once the domain's certificate is active.
function publicUrl(setup: Setup): Record<string, string> {
  const domain = setup.currentDomain();
  if (domain === undefined || setup.tls().resolver().nameCert(domain).status !== "active") return {};
  const value = `https://${domain}`;
  return headerValue(value) ? { [hostnames.PUBLIC_URL_HEADER]: value } : {};
}

/// `HeaderValue::from_str`: visible ASCII, space, tab and any non-ASCII UTF-8 byte.
function headerValue(text: string): boolean {
  for (const byte of Buffer.from(text, "utf8")) {
    if (!((byte >= 32 && byte !== 127) || byte === 9)) return false;
  }
  return true;
}

/// `Mode`'s `Debug` form, as the Rust log line printed it.
function debugMode(mode: string): string {
  return mode.charAt(0).toUpperCase() + mode.slice(1);
}
