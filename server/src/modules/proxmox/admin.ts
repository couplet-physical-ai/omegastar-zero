// Hosts, settings and enrollment: what `proxmox:admin` holders change, and the two public enrollment routes.

import type { Context } from "hono";

import {
  Actor,
  OmzError,
  actorOf,
  audit,
  compareUtf8,
  json,
  jsonBody,
  nowNanos,
  parseIpAddr,
  pathUuid,
  queryParams,
  timestampFromNanos,
  timestampMicros,
} from "../../core/index.ts";
import type { AppState, IpAddr, OmzEnv } from "../../core/index.ts";
import { ADMIN, READ, notFound } from "./api.ts";
import * as enrollment from "./enroll.ts";
import { CODE_MINUTES, isIpv6 } from "./enroll.ts";
import { ProxmoxError } from "./error.ts";
import * as hosts from "./hosts.ts";
import { live } from "./live.ts";
import {
  EnrollCodeParamsSchema,
  EnrollRequestSchema,
  HostAddSchema,
  SettingsSchema,
  settingsWire,
} from "./model.ts";
import type { EnrollCode, Enrolled, Host, HostTest, Settings } from "./model.ts";
import { tell } from "./poller.ts";
import { PORT, Pve, normalizeFingerprint, normalizeUrl } from "./pve.ts";
import type { Token } from "./pve.ts";
import * as store from "./store.ts";

type C = Context<OmzEnv>;

/** A `ProxmoxError` reaching the handler boundary answers as Rust's `From<ProxmoxError> for Error` does. */
async function answering(work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (error) {
    throw error instanceof ProxmoxError ? error.toOmz() : error;
  }
}

/** `ProxmoxError::on_field`, for a failure of one input check. */
function onField<T>(field: string, work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw error instanceof ProxmoxError ? error.onField(field) : error;
  }
}

async function onFieldAsync<T>(field: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw error instanceof ProxmoxError ? error.onField(field) : error;
  }
}

/** The address the request came from, when the server knows it. */
export function peer(c: C): IpAddr | null {
  const found = c.get("peer");
  return found === undefined ? null : parseIpAddr(found.address);
}

/** The `Host` header when it is visible ASCII, as `HeaderValue::to_str` reads it. */
function hostHeader(c: C): string | null {
  const value = c.req.header("host");
  return value !== undefined && /^[\t\x20-\x7e]*$/.test(value) ? value : null;
}

/** Fields in `BTreeMap` order, failing with the first one's message. */
function invalid(code: string, failed: [string, string][]): void {
  const sorted = failed.toSorted((a, b) => compareUtf8(a[0], b[0]));
  const first = sorted[0];
  if (first === undefined) {
    return;
  }
  throw OmzError.invalid(code, first[1], Object.fromEntries(sorted));
}

export async function settingsGet(state: AppState, c: C): Promise<Response> {
  return answering(async () => {
    const actor = actorOf(c);
    actor.require(READ);
    return json(c, settingsWire(await store.settings(state.db().sql)));
  });
}

const SHARE = "Use a share above 0 and up to 1, such as 0.9";

/** Refuses values the poller cannot use, naming each one in `error.fields`. */
const share = (value: number): boolean => !(value > 0 && value <= 1);

export function checkSettings(settings: Settings): void {
  const limits = settings.thresholds;
  const checks: [string, boolean, string][] = [
    ["poll_s", !(settings.poll_s >= 2 && settings.poll_s <= 300), "Use 2 to 300 seconds"],
    ["thresholds.cpu", share(limits.cpu), SHARE],
    ["thresholds.mem", share(limits.mem), SHARE],
    ["thresholds.storage", share(limits.storage), SHARE],
    ["thresholds.sustain_s", limits.sustain_s > 86_400, "Use at most 86400 seconds"],
  ];
  invalid(
    "invalid_settings",
    checks.filter(([, wrong]) => wrong).map(([field, , message]) => [field, message]),
  );
}

/** The token fields `proxmox.host_add` needs before it calls the host. */
export function checkToken(token: Token): void {
  const checks: [string, string, string][] = [
    ["token_id", token.id, "A token id, such as omz@pve!omz, is required"],
    ["token_secret", token.secret, "A token secret is required"],
  ];
  invalid(
    "token_required",
    checks.filter(([, value]) => value === "").map(([field, , message]) => [field, message]),
  );
}

export async function settingsPut(state: AppState, c: C): Promise<Response> {
  return answering(async () => {
    const actor = actorOf(c);
    const settings: Settings = await jsonBody(c, SettingsSchema);
    actor.require(ADMIN);
    checkSettings(settings);
    const pool = state.db().sql;
    await store.setSettings(pool, settings);
    await audit.record(pool, actor, "proxmox.settings_put", "proxmox", settingsWire(settings));
    live(state).wake.notifyOne();
    return json(c, settingsWire(settings));
  });
}

/** The later of two optional times; `null` is earliest, and a tie keeps the second, as `Ord::max`. */
function later(a: string | null, b: string | null): string | null {
  if (a === null) {
    return b;
  }
  if (b === null) {
    return a;
  }
  return timestampMicros(a) > timestampMicros(b) ? a : b;
}

export async function hostList(state: AppState, c: C): Promise<Response> {
  return answering(async () => {
    const actor = actorOf(c);
    actor.require(READ);
    const rows = await store.hosts(state.db().sql);
    const shared = live(state);
    const reach = shared.reach();
    const views: Host[] = rows.map((row) => {
      const host = hosts.view(row, reach.get(row.id) ?? null);
      const held = shared.host(row.id);
      let seen: string | null = null;
      if (held !== null) {
        for (const node of held.nodes.values()) {
          if (node.last_seen !== null) {
            seen = seen === null ? node.last_seen : later(seen, node.last_seen);
          }
        }
      }
      host.last_seen = later(host.last_seen, seen);
      return host;
    });
    return json(c, views);
  });
}

export async function hostAdd(state: AppState, c: C): Promise<Response> {
  return answering(async () => {
    const actor = actorOf(c);
    const body = await jsonBody(c, HostAddSchema);
    actor.require(ADMIN);
    const url = onField("url", () => normalizeUrl(body.url));
    const token: Token = { id: body.token_id.trim(), secret: body.token_secret.trim() };
    checkToken(token);
    const fingerprint = await onFieldAsync("fingerprint", () =>
      hosts.pinFor(url, body.fingerprint ?? null, c.req.raw.signal),
    );
    const checked = await hosts.check([url], fingerprint, token, c.req.raw.signal);
    const pool = state.db().sql;
    const next = await hosts.record(pool, checked, token, [], actor.person() ?? null);
    const row = await pool.begin(async (tx) => {
      const saved = await store.saveHost(tx, next);
      await audit.record(tx, actor, "proxmox.host_add", `proxmox_host:${saved.id}`, {
        url: saved.url,
        cluster: saved.cluster,
        nodes: saved.nodes,
      });
      return saved;
    });
    live(state).wake.notifyOne();
    return json(c, hosts.view(row, null), 201);
  });
}

export async function hostRemove(state: AppState, c: C): Promise<Response> {
  return answering(async () => {
    const actor = actorOf(c);
    const id = pathUuid(c, "id");
    actor.require(ADMIN);
    const pool = state.db().sql;
    if (!(await store.deleteHost(pool, id))) {
      throw notFound("Proxmox host");
    }
    await audit.record(pool, actor, "proxmox.host_remove", `proxmox_host:${id}`, {});
    const shared = live(state);
    const changes = shared.retain(await store.hosts(pool));
    await tell(state, pool, changes, await store.settings(pool));
    return c.body(null, 204);
  });
}

export async function hostTest(state: AppState, c: C): Promise<Response> {
  return answering(async () => {
    const actor = actorOf(c);
    const id = pathUuid(c, "id");
    actor.require(ADMIN);
    const pool = state.db().sql;
    const row = await store.host(pool, id);
    if (row === null) {
      throw notFound("Proxmox host");
    }
    const token = await hosts.token(pool, row);
    const url = normalizeUrl(row.url);
    let tested: HostTest;
    try {
      const found = await hosts.discover(new Pve(url, row.fingerprint, token), c.req.raw.signal);
      tested = {
        ok: true,
        version: found.version,
        cluster: found.cluster,
        nodes: hosts.discoveredNames(found),
        error_code: null,
        error: null,
      };
    } catch (error) {
      if (!(error instanceof ProxmoxError)) {
        throw error;
      }
      tested = {
        ok: false,
        version: null,
        cluster: null,
        nodes: [],
        error_code: error.code(),
        error: error.chain(),
      };
    }
    return json(c, tested);
  });
}

export async function enrollCode(state: AppState, c: C): Promise<Response> {
  return answering(async () => {
    const actor = actorOf(c);
    const host = hostHeader(c);
    const params = queryParams(c, EnrollCodeParamsSchema);
    actor.require(ADMIN);
    const base = onField("address", () => enrollment.base(state, host, params.address ?? null));
    const code = enrollment.newCode();
    // `Utc::now() + Duration::minutes(CODE_MINUTES)` preserves nanoseconds on the wire and in the audit entry.
    // The store binds the timestamp at microsecond precision, as sqlx did.
    const expiresAt = timestampFromNanos(nowNanos() + BigInt(CODE_MINUTES) * 60n * 1_000_000_000n);
    const pool = state.db().sql;
    await store.insertCode(pool, enrollment.codeHash(code), actor.person() ?? null, expiresAt);
    await audit.record(pool, actor, "proxmox.enroll_code", "proxmox", { expires_at: expiresAt });
    const answer: EnrollCode = {
      code,
      expires_at: expiresAt,
      command: enrollment.command(base, code),
    };
    return json(c, answer, 201);
  });
}

export async function enrollScript(state: AppState, c: C): Promise<Response> {
  return answering(async () => {
    const base = enrollment.base(state, hostHeader(c), null, true);
    return c.body(enrollment.script(base), 200, {
      "content-type": "text/x-shellscript; charset=utf-8",
    });
  });
}

/** The addresses to try for an enrolling node: the one it sent, then the one its request came from. */
export function enrollUrls(sent: string | null, from: IpAddr | null): URL[] {
  const urls: URL[] = [];
  if (sent !== null && sent.trim() !== "") {
    urls.push(normalizeUrl(sent));
  }
  if (from !== null) {
    const fromPeer = isIpv6(from) ? `https://[${from}]:${PORT}` : `https://${from}:${PORT}`;
    const url = normalizeUrl(fromPeer);
    if (!urls.some((known) => known.href === url.href)) {
      urls.push(url);
    }
  }
  return urls;
}

export async function enroll(state: AppState, c: C): Promise<Response> {
  return answering(async () => {
    const from = peer(c);
    const body = await jsonBody(c, EnrollRequestSchema);
    const pool = state.db().sql;
    const hash = enrollment.codeHash(body.code);
    const made = await store.liveCode(pool, hash);
    if (made === null) {
      throw new ProxmoxError({ kind: "CodeExpired" });
    }
    const fingerprint = onField("fingerprint", () => normalizeFingerprint(body.fingerprint));
    const token: Token = { id: body.token_id, secret: body.token_secret };
    const urls = onField("url", () => enrollUrls(body.url ?? null, from));
    const checked = await hosts.check(urls, fingerprint, token, c.req.raw.signal);
    const next = await hosts.record(pool, checked, token, body.nodes, made.createdBy);
    const row = await pool.begin(async (tx) => {
      const sql = tx;
      const saved = await store.saveHost(sql, next);
      if (!(await store.useCode(sql, hash, saved.id))) {
        throw new ProxmoxError({ kind: "CodeExpired" });
      }
      await audit.record(sql, Actor.anonymous(), "proxmox.enroll", `proxmox_host:${saved.id}`, {
        node: body.node,
        cluster: saved.cluster,
        url: saved.url,
        code_by: made.createdBy,
      });
      return saved;
    });
    live(state).wake.notifyOne();
    const answer: Enrolled = {
      host_id: row.id,
      name: row.name,
      cluster: row.cluster,
      nodes: row.nodes,
    };
    return json(c, answer, 201);
  });
}
