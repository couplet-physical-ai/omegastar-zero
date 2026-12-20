//! `/api/v1/server/*`: the domain, certificates, Google sign-in and service hosts after setup, for admins
//! and for root on the server (`Authorization: Local`). Every change is audited.
//!
//! The OpenAPI document of these operations (utoipa `ServerApi`:
//! server.domain.*, server.certificate.*, server.google.*, server.hostnames.*) lives in the module's `openapi.ts`.

import { type Context, Hono } from "hono";
import { z } from "zod";

import {
  type Actor,
  actorOf,
  ADMIN,
  audit,
  bool,
  jsonBody,
  type OmzEnv,
  OmzError,
  pathParam,
  serde,
  string,
  u16,
} from "../../core/index.ts";

import { validDomain } from "./api.ts";
import { type Check, Dropped, google, MEET, preflight, reconfigure, view, Wanted } from "./domain.ts";
import { intoError, SetupError } from "./error.ts";
import * as hostnames from "./hostnames.ts";
import type { Setup } from "./machine.ts";
import * as peers from "./peers.ts";
import { removeDomain as forgetDomain, saveDomain } from "./serverfile.ts";
import * as tls from "./tls.ts";

type Ctx = Context<OmzEnv>;

/// Converts handler failures like Rust's `?`: `SetupError` maps through `From<SetupError> for omz_core::Error`.
/// Other errors pass through unchanged.
/// A disconnected request stops at its wait point with [`Dropped`]. The response is not delivered.
/// Nginx reports 499 for a client-closed request, and the handler logs nothing, matching Rust.
function handler(run: (c: Ctx) => Promise<Response>): (c: Ctx) => Promise<Response> {
  return async (c) => {
    try {
      return await run(c);
    } catch (error) {
      if (error instanceof Dropped) return new Response(null, { status: 499 });
      throw intoError(error);
    }
  };
}

export function router(setup: Setup): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/server/domain", handler((c) => show(setup, c)));
  app.put("/api/v1/server/domain", handler((c) => setDomain(setup, c)));
  app.delete("/api/v1/server/domain", handler((c) => removeDomainRoute(setup, c)));
  app.post("/api/v1/server/domain/check", handler((c) => checkDomain(setup, c)));
  app.put("/api/v1/server/certificate", handler((c) => setCertificate(setup, c)));
  app.delete("/api/v1/server/certificate", handler((c) => removeCertificate(setup, c)));
  app.post("/api/v1/server/certificate/pinned/rotate", handler((c) => rotatePinned(setup, c)));
  app.put("/api/v1/server/sso/google", handler((c) => setGoogle(setup, c)));
  app.delete("/api/v1/server/sso/google", handler((c) => removeGoogle(setup, c)));
  app.get("/api/v1/server/hostnames", handler((c) => listHostnames(setup, c)));
  app.put("/api/v1/server/hostnames/:service", handler((c) => setHostname(setup, c)));
  app.delete("/api/v1/server/hostnames/:service", handler((c) => removeHostname(setup, c)));
  return app;
}

/// Changes need setup complete: during setup, the setup flow sets the domain and Google sign-in.
function ready(setup: Setup, actor: Actor): void {
  actor.require(ADMIN);
  if (setup.app().mode() !== "ready") {
    throw OmzError.domain(
      409,
      "setup_incomplete",
      "setup is not complete yet",
      "Finish setup first; its domain and sign-in steps cover this.",
    );
  }
}

async function record(setup: Setup, actor: Actor, action: string, target: string, data: unknown): Promise<void> {
  await audit.record(setup.app().db().sql, actor, action, target, data);
}

/// 202 when a change started, 200 when there was nothing to do.
async function viewed(c: Ctx, setup: Setup, status: 200 | 202): Promise<Response> {
  return c.json(await view(setup), status);
}

/// `server.domain.show`: the domain, its certificate, Google sign-in and the service hosts.
async function show(setup: Setup, c: Ctx): Promise<Response> {
  actorOf(c).require(ADMIN);
  return c.json(await view(setup));
}

/// `#[serde(deny_unknown_fields)] struct CheckInput`.
export const CheckInput = serde(
  z
    .object({
      domain: string().describe("The domain to check, e.g. `work.example.com`."),
      /// `Option<bool>`.
      meetings: bool().nullish().describe("Also give the advice Meetings needs (UDP 10000); default true."),
    })
    .strict(),
  { name: "CheckInput" },
);

/// `server.domain.check`: check a domain before using it.
async function checkDomain(setup: Setup, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const input = await jsonBody(c, CheckInput);
  actor.require(ADMIN);
  const domain = validDomain(input.domain);
  const wanted = Wanted.meetings(input.meetings ?? undefined, true);
  return c.json(await preflight(setup, domain, wanted, c.req.raw.signal));
}

/// `#[serde(deny_unknown_fields)] struct DomainInput`.
const DomainInput = serde(
  z
    .object({
      /// The domain, e.g. `work.example.com`.
      domain: string(),
      /// Whether to skip the preflight, e.g. on a private network with an uploaded certificate.
      /// `#[serde(default)] bool`: absent is false, null is refused.
      skip_checks: bool().default(false),
      /// Turn on Meetings at `meet.<domain>` in the same step. Default: on for a new domain, unchanged otherwise.
      meetings: bool().nullish(),
    })
    .strict(),
  { name: "DomainInput" },
);

function notReady(check: Check): OmzError {
  return OmzError.domain(
    409,
    "domain_not_ready",
    check.advice.join(" "),
    "Fix what the message says and try again, check with server.domain.check, or pass skip_checks.",
  );
}

/// `server.domain.set`: set or change the domain.
async function setDomain(setup: Setup, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const input = await jsonBody(c, DomainInput);
  const skipChecks = input.skip_checks;
  const meetings = input.meetings ?? undefined;
  ready(setup, actor);
  const domain = validDomain(input.domain);
  const previous = setup.currentDomain();
  const same = previous === domain;
  const failed = setup.apply().state().status === "failed";
  if (same && !failed && meetings === undefined) {
    return viewed(c, setup, 200);
  }
  const wanted = Wanted.meetings(meetings, same ? undefined : true);
  if (!skipChecks) {
    const found = await preflight(setup, domain, wanted, c.req.raw.signal);
    if (!found.ready) {
      throw notReady(found);
    }
  }
  saveDomain(setup.configPath(), domain);
  await setup.changeDomain(domain);
  const data = { previous: previous ?? null, skip_checks: skipChecks, meetings: wanted.on.includes(MEET) };
  await record(setup, actor, "server.domain.set", domain, data);
  reconfigure(setup, wanted);
  return viewed(c, setup, 202);
}

/// `server.domain.remove`: remove the domain.
async function removeDomainRoute(setup: Setup, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  ready(setup, actor);
  const previous = setup.currentDomain();
  if (previous === undefined) {
    return retryRemoval(c, setup, actor);
  }
  if ((await google(setup.app(), undefined)).enabled) {
    throw OmzError.domain(
      409,
      "google_needs_domain",
      "Google sign-in is on, and it needs the domain",
      "Turn Google sign-in off first with server.google.remove.",
    );
  }
  forgetDomain(setup.configPath());
  await setup.changeDomain(undefined);
  await record(setup, actor, "server.domain.remove", previous, {});
  reconfigure(setup, Wanted.allOff());
  return viewed(c, setup, 202);
}

/// Without a domain, moves the services back to the address again when the last move failed.
async function retryRemoval(c: Ctx, setup: Setup, actor: Actor): Promise<Response> {
  if (setup.apply().state().status !== "failed") {
    return viewed(c, setup, 200);
  }
  const data = { retry: true };
  await record(setup, actor, "server.domain.remove", "", data);
  reconfigure(setup, Wanted.allOff());
  return viewed(c, setup, 202);
}

/// `#[serde(deny_unknown_fields)] struct CertificateInput`.
export const CertificateInput = serde(
  z
    .object({
      cert_pem: string().describe("The certificate chain in PEM, leaf first."),
      key_pem: string().describe("Its private key in PEM (PKCS#8, PKCS#1 or SEC1)."),
    })
    .strict(),
  { name: "CertificateInput" },
);

/// `server.certificate.set`: use your own certificate.
async function setCertificate(setup: Setup, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const input = await jsonBody(c, CertificateInput);
  ready(setup, actor);
  const custom = tls.parseCustom(input.cert_pem, input.key_pem);
  tls.saveCustom(setup.app().config().dataDir, input.cert_pem, input.key_pem);
  const data = { names: custom.info.names, issuer: custom.info.issuer, not_after: custom.info.not_after };
  const target = custom.info.names.join(",");
  setup.tls().resolver().setCustom(custom);
  await record(setup, actor, "server.certificate.set", target, data);
  return c.json(await view(setup));
}

/// `server.certificate.remove`: stop using your own certificate.
async function removeCertificate(setup: Setup, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  ready(setup, actor);
  const had = setup.tls().resolver().custom();
  tls.removeCustom(setup.app().config().dataDir);
  setup.tls().resolver().setCustom(undefined);
  if (had !== undefined) {
    const data = { names: had.names };
    await record(setup, actor, "server.certificate.remove", had.names.join(","), data);
  }
  return c.json(await view(setup));
}

/// `server.certificate.rotate_pinned`: replace the pinned certificate.
async function rotatePinned(setup: Setup, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  ready(setup, actor);
  const old = setup.tls().fingerprint();
  const names = tls.names(setup.hosts());
  await tls.createRotatedPinned(setup.app().config(), setup.tls(), names);
  const fresh = setup.tls().fingerprint();
  const data = { old_fingerprint: old, fingerprint: fresh, names };
  await record(setup, actor, "server.certificate.rotate_pinned", fresh, data);
  return c.json(await view(setup));
}

/// `#[serde(deny_unknown_fields)] struct GoogleInput`.
const GoogleInput = serde(
  z
    .object({
      /// OAuth client ID from Google Cloud, `….apps.googleusercontent.com`.
      client_id: string(),
      client_secret: string(),
    })
    .strict(),
  { name: "GoogleInput" },
);

/// `server.google.set`: turn on Google sign-in.
async function setGoogle(setup: Setup, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const input = await jsonBody(c, GoogleInput);
  ready(setup, actor);
  if (setup.currentDomain() === undefined) {
    throw new SetupError({
      kind: "Invalid",
      code: "domain_required",
      message: "Google sign-in needs a domain; set one with server.domain.set",
    });
  }
  const clientId = input.client_id.trim();
  const clientSecret = input.client_secret.trim();
  const required: [string, string, string][] = [
    ["client_id", clientId, "A client ID is required"],
    ["client_secret", clientSecret, "A client secret is required"],
  ];
  for (const [field, value, message] of required) {
    if (value === "") {
      throw OmzError.field("invalid_google_client", field, message);
    }
  }
  await peers.configureGoogle(setup.app(), clientId, clientSecret);
  await record(setup, actor, "server.google.set", clientId, {});
  return c.json(await view(setup));
}

/// `server.google.remove`: turn off Google sign-in.
async function removeGoogle(setup: Setup, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  ready(setup, actor);
  if ((await google(setup.app(), undefined)).enabled) {
    await peers.disableGoogle(setup.app());
    await record(setup, actor, "server.google.remove", "google", {});
  }
  return c.json(await view(setup));
}

/// `server.hostnames.list`: the service hosts.
async function listHostnames(setup: Setup, c: Ctx): Promise<Response> {
  actorOf(c).require(ADMIN);
  return c.json(setup.hostnameViews());
}

/// `#[serde(deny_unknown_fields)] struct HostnameInput`.
export const HostnameInput = serde(
  z
    .object({
      prefix: string().describe(
        "One DNS label other than `www` and `api`; the service is served at `<prefix>.<domain>`.",
      ),
      upstream: string().describe(
        "Plain-HTTP `host:port` of the service: an address, a DNS name or a K3s Service name.",
      ),
      /// `Option<u16>`.
      port: u16()
        .nullish()
        .describe("Dedicated port without a domain; default the lowest free one from 7446 to 7499, kept afterwards."),
    })
    .strict(),
  { name: "HostnameInput" },
);

/// `server.hostnames.set`: give a service its own host.
async function setHostname(setup: Setup, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const service = pathParam(c, "service");
  const input = await jsonBody(c, HostnameInput);
  ready(setup, actor);
  const hostname: hostnames.Hostname = {
    service,
    prefix: input.prefix,
    upstream: input.upstream,
    port: input.port ?? undefined,
  };
  const [entry, entries] = await hostnames.put(setup.app(), hostname);
  setup.setHostnames(entries);
  const data = { prefix: entry.prefix, upstream: entry.upstream, port: entry.port };
  await record(setup, actor, "server.hostnames.set", entry.service, data);
  return c.json(setup.hostnameView(entry));
}

/// `server.hostnames.remove`: take a service's host away.
async function removeHostname(setup: Setup, c: Ctx): Promise<Response> {
  const actor = actorOf(c);
  const service = pathParam(c, "service");
  ready(setup, actor);
  const [removed, entries] = await hostnames.delete(setup.app(), service);
  setup.setHostnames(entries);
  if (removed) {
    await record(setup, actor, "server.hostnames.remove", service, {});
  }
  return c.body(null, 204);
}
