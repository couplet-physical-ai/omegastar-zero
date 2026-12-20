//! The OpenAPI fragment of the setup module (utoipa's `SetupApi`, `ServerApi`, `RuntimeApi` and `UpdateApi`):
//! the `setup.*`, `server.*`, `server.runtime.*` and `server.update.*` operations, generated from zod.
//!
//! Request bodies and queries are the schemas the handlers read them with, registered as they are. The answers,
//! TypeScript interfaces in the module, get zod schemas here for the document only.
//!
//! Where two Rust types shared a name, utoipa kept one schema for that name.
//! The v0.2.5 document refers to the shared schema in both places.
//! `DomainInput` is setup's; `server.domain.set` reads its own with `skip_checks`.
//! `GoogleInput` is setup's too.
//! `ServiceView` is the domain view's; `RuntimeView.services` holds the runtime view.
//! `Phase` is setup's; `RunView.phase` holds an update phase.
//! The document retains those references.

import { z } from "zod";

import { moduleOpenApi, type OpenApi, OpenApiRegistry } from "../../core/index.ts";
import {
  type AdminCreated,
  AdminInput,
  DatabaseInput,
  DomainInput,
  GoogleInput,
  RetryInput,
  SsoInput,
  StepIdInput,
} from "./api.ts";
import type {
  ApplyState,
  ApplyStatus,
  Check,
  DomainStatus,
  DomainView,
  Google,
  NameCheck,
  Port,
  Problem,
  ServiceView,
} from "./domain.ts";
import type { HostCert, HostnameView } from "./hostnames.ts";
import type { ContainerView, HealthView, Logs, Rollout, RolloutStatus } from "./runtime_api.ts";
import { LogQuerySchema } from "./runtime_api.ts";
import { CertificateInput, CheckInput, HostnameInput } from "./server_api.ts";
import type { Need, Phase, SetupState, Status, Step, StepId } from "./state.ts";
import type { CertInfo, CertStatus, Source } from "./tls.ts";
import type { LatestView, SelfUpdate } from "./update/api.ts";
import { ApplyRequestSchema } from "./update/api.ts";
import type { UpdateSettings } from "./update/store.ts";
import { SettingsChange } from "./update/store.ts";


/**
 * `Option<T>` in an answer is always written. `None` is `null`, but the field is omitted from `required`, as in utoipa.
 * The schema accepts a missing field so the generator omits it from `required`. Its type matches the interface.
 */
function option<S extends z.ZodType>(schema: S): z.ZodNullable<S> {
  return schema.nullable().optional() as unknown as z.ZodNullable<S>;
}

/** [`option`] of a registered schema: utoipa's `oneOf: [{ $ref }, { type: "null" }]`. */
function optionRef<S extends z.ZodType>(schema: S): z.ZodNullable<S> {
  return z.union([schema, z.null()]).optional() as unknown as z.ZodNullable<S>;
}

/** The registry, declared on first use: the route files it reads import the module's index, which imports this. */
let REGISTRY: OpenApiRegistry | undefined;

/// The setup, `server.*`, `server.runtime.*` and `server.update.*` operations.
export function openapi(): OpenApi {
  REGISTRY ??= declare();
  return moduleOpenApi(REGISTRY, { title: "omz-setup", description: "Omegastar Zero Setup module" });
}

/** Every schema and operation of the fragment. */
function declare(): OpenApiRegistry {
  const registry = new OpenApiRegistry();

  // Requests: the schemas the handlers read, as they are. Where a request refers to another schema, the copy
  // registered for the document takes the field's place, so the document writes a `$ref` there.

  const S_AdminInput = registry.register("AdminInput", AdminInput);
  const S_DatabaseInput = registry.register("DatabaseInput", DatabaseInput);
  const S_DomainInput = registry.register("DomainInput", DomainInput);
  const S_GoogleInput = registry.register("GoogleInput", GoogleInput);
  const S_SsoInput = registry.register(
    "SsoInput",
    SsoInput.extend({ google: z.union([S_GoogleInput, z.null()]).optional() }),
  );
  const S_StepId = registry.register(
    "StepId",
    StepIdInput.describe("One unit of setup work, in the order the steps run.") satisfies z.ZodType<StepId>,
  );
  const S_RetryInput = registry.register("RetryInput", RetryInput.extend({ step: S_StepId }));
  const S_CheckInput = registry.register("CheckInput", CheckInput);
  const S_CertificateInput = registry.register("CertificateInput", CertificateInput);
  const S_HostnameInput = registry.register("HostnameInput", HostnameInput);
  const S_ApplyRequest = registry.register("ApplyRequest", ApplyRequestSchema);
  const S_SettingsChange = registry.register("SettingsChange", SettingsChange.schema);

  // Answers.

  const S_AdminCreated = registry.register(
    "AdminCreated",
    z
      .object({
        api_key: z.string().describe("Personal API key for the CLI and agents."),
        session: z.string().describe("Session token, also usable as the `omz_session` cookie."),
      })
      .describe("The first admin's credentials, shown once.") satisfies z.ZodType<AdminCreated>,
  );

  const S_ApplyStatus = registry.register(
    "ApplyStatus",
    z
      .enum(["idle", "running", "done", "failed"])
      .describe("Where moving the services to a new address stands.") satisfies z.ZodType<ApplyStatus>,
  );

  const S_ApplyState = registry.register(
    "ApplyState",
    z.object({ status: S_ApplyStatus, detail: z.string() }) satisfies z.ZodType<ApplyState>,
  );

  const S_Source = registry.register(
    "Source",
    z.enum(["self_signed", "acme", "custom"]).describe("Where a certificate comes from.") satisfies z.ZodType<Source>,
  );

  const S_CertInfo = registry.register(
    "CertInfo",
    z
      .object({
        source: S_Source,
        names: z.array(z.string()).describe("DNS names and addresses it covers."),
        issuer: z.string().describe("The issuer's common name, or its whole name when it has none."),
        not_after: z.iso.datetime(),
      })
      .describe("What a certificate says about itself.") satisfies z.ZodType<CertInfo>,
  );

  const S_CertStatus = registry.register(
    "CertStatus",
    z
      .enum(["issuing", "active", "error"])
      .describe("How far the certificate for one name has come.") satisfies z.ZodType<CertStatus>,
  );

  const S_NameCheck = registry.register(
    "NameCheck",
    z
      .object({ name: z.string(), resolves_to: z.array(z.string()), matches: z.boolean() })
      .describe("The DNS answer for one service host.") satisfies z.ZodType<NameCheck>,
  );

  const S_Port = registry.register(
    "Port",
    z
      .enum(["open", "closed", "unknown"])
      .describe("Whether port 443 answers on the server's public address.") satisfies z.ZodType<Port>,
  );

  const S_Check = registry.register(
    "Check",
    z
      .object({
        domain: z.string(),
        expected_ips: z
          .array(z.string())
          .describe("This server's addresses; the domain's A/AAAA records must name only these."),
        resolves_to: z.array(z.string()),
        matches: z.boolean().describe("The domain resolves, to this server only."),
        port_443: S_Port,
        ready: z
          .boolean()
          .describe(
            "`matches` and port 443 not closed; `PUT /api/v1/server/domain` refuses otherwise unless `skip_checks`.",
          ),
        advice: z.array(z.string()).describe("Plain-language next steps, empty when there is nothing to do."),
        hostnames: z
          .array(S_NameCheck)
          .describe("The `<prefix>.<domain>` of each service host; these do not block `ready`."),
      })
      .describe(
        "The preflight answer: whether certificates can be issued for the domain, and what to fix otherwise.",
      ) satisfies z.ZodType<Check>,
  );

  // Listed by utoipa though no operation refers to it, as the runtime's `ServiceView` is not in the document.
  registry.register(
    "ContainerView",
    z
      .object({ name: z.string(), image: z.string() })
      .describe("A container of a service and its pinned image.") satisfies z.ZodType<ContainerView>,
  );

  const S_DomainStatus = registry.register(
    "DomainStatus",
    z
      .enum(["none", "issuing", "active", "error"])
      .describe("How far the domain's certificate has come.") satisfies z.ZodType<DomainStatus>,
  );

  const S_Problem = registry.register(
    "Problem",
    z.object({ code: z.string(), message: z.string() }) satisfies z.ZodType<Problem>,
  );

  const S_Google = registry.register(
    "Google",
    z
      .object({
        enabled: z.boolean(),
        redirect_uri: option(z.string()).describe(
          "The authorized redirect URI to add to the OAuth client in Google Cloud; null without a domain.",
        ),
      })
      .describe("Google sign-in, and what the Google OAuth client must allow.") satisfies z.ZodType<Google>,
  );

  const S_HostCert = registry.register(
    "HostCert",
    z
      .object({ status: S_CertStatus, not_after: option(z.string()) })
      .describe("The certificate state of a service host.") satisfies z.ZodType<HostCert>,
  );

  const S_HostnameView = registry.register(
    "HostnameView",
    z
      .object({
        service: z.string(),
        prefix: z.string(),
        upstream: z.string(),
        port: z.int().min(0).openapi({ format: "int32" }),
        url: z.string().describe("Where people open the service."),
        certificate: optionRef(
          S_HostCert.openapi({
            description: "Null without a domain: the dedicated port serves the pinned certificate.",
          }),
        ),
        host: option(z.string()).describe("`<prefix>.<domain>`, or null without a domain."),
      })
      .describe("A service host as the API shows it.") satisfies z.ZodType<HostnameView>,
  );

  const S_ServiceView = registry.register(
    "ServiceView",
    z
      .object({ id: z.string(), label: z.string(), enabled: z.boolean() })
      .describe("A domain service in the view.") satisfies z.ZodType<ServiceView>,
  );

  const S_DomainView = registry.register(
    "DomainView",
    z
      .object({
        status: S_DomainStatus,
        fingerprint: z
          .string()
          .describe("SHA-256 of the pinned certificate, which connections by address get."),
        public_ip: z.string(),
        public_url: z.string(),
        google: S_Google,
        apply: S_ApplyState.openapi({
          description: "Keycloak, Vaultwarden and Zulip moving to a changed address in the background.",
        }),
        hostnames: z.array(S_HostnameView),
        services: z.array(S_ServiceView).describe("Core services that need the domain, such as Meetings."),
        certificate: optionRef(
          S_CertInfo.openapi({
            description: "What browsers get: the domain's certificate, or the pinned one without a domain.",
          }),
        ),
        custom_certificate: optionRef(
          S_CertInfo.openapi({
            description: "The uploaded certificate, if any; it answers for the names it covers.",
          }),
        ),
        domain: option(z.string()),
        error: optionRef(S_Problem),
      })
      .describe("The server's domain, certificates and Google sign-in.") satisfies z.ZodType<DomainView>,
  );

  // Listed by utoipa though no operation refers to it, as the runtime's `ServiceView` is not in the document.
  registry.register(
    "HealthView",
    z
      .enum(["missing", "stopped", "starting", "ready", "unknown"])
      .describe("What the runtime says about a service.") satisfies z.ZodType<HealthView>,
  );

  const S_LatestView = registry.register(
    "LatestView",
    z
      .object({
        version: z.string(),
        notes: z.string().describe("The start of its release notes (Markdown)."),
        notes_url: option(z.string()).describe("Where the full notes are."),
        published_at: option(z.string()).describe("When it was published (RFC 3339)."),
      })
      .describe("The latest release the last check found.") satisfies z.ZodType<LatestView>,
  );

  const S_Logs = registry.register(
    "Logs",
    z
      .object({ service: z.string(), container: z.string(), text: z.string() })
      .describe("The last lines a container wrote.") satisfies z.ZodType<Logs>,
  );

  const S_Need = registry.register(
    "Need",
    z.enum(["database", "domain", "sso", "admin"]).describe("An input the server waits for.") satisfies z.ZodType<Need>,
  );

  /// `omz_update::Outcome`.
  const S_Outcome = registry.register(
    "Outcome",
    z.enum(["done", "rolled_back", "failed"]).describe("How an update ended."),
  );

  const S_Phase = registry.register(
    "Phase",
    z.enum([
      "images",
      "database",
      "services",
      "bootstrap",
      "domain",
      "sso",
      "admin",
      "done",
    ]) satisfies z.ZodType<Phase>,
  );

  const S_RolloutStatus = registry.register(
    "RolloutStatus",
    z.enum(["idle", "running", "done", "failed"]) satisfies z.ZodType<RolloutStatus>,
  );

  const S_Rollout = registry.register(
    "Rollout",
    z
      .object({
        status: S_RolloutStatus,
        detail: z.string().describe("What it did or why it failed."),
        queued: z
          .array(z.string())
          .describe("Rollouts asked for while this one runs, in the order they will run."),
        action: option(z.string()).describe("`start`, `reconcile` or `restart <service>`."),
      })
      .describe(
        "A rollout: `server.runtime.reconcile`, `server.runtime.restart`, or the server start applying new settings\nand images.",
      ) satisfies z.ZodType<Rollout>,
  );

  /// `omz_update::RunView`; `phase` refers to setup's `Phase` as the v0.2.5 document does.
  const S_RunView = registry.register(
    "RunView",
    z
      .object({
        id: z.string(),
        phase: S_Phase,
        from: z.string(),
        to: z.string(),
        detail: z.string().describe("What the phase does, or why the update ended as it did."),
        started_at: z.iso.datetime(),
        finished_at: option(z.iso.datetime()),
        outcome: optionRef(S_Outcome.openapi({ description: "Set once it ended." })),
        progress: option(z.int().min(0)).openapi({
          format: "int32",
          description: "Whole percent of the download, while downloading and the size is known.",
        }),
      })
      .describe("An update as the API shows it."),
  );

  /// `RuntimeView`; `services` refers to the domain view's `ServiceView` as the v0.2.5 document does.
  const S_RuntimeView = registry.register(
    "RuntimeView",
    z
      .object({
        kind: z.string().describe("Always `k3s`."),
        namespace: z.string().describe("The namespace the services run in."),
        k3s_config: z.string().describe("The cluster's credentials file."),
        services: z.array(S_ServiceView),
        rollout: S_Rollout,
      })
      .describe("Where the bundled services run and how they are."),
  );

  const S_SelfUpdate = registry.register(
    "SelfUpdate",
    z
      .object({
        supported: z.boolean(),
        reason: option(z.string()).describe("Why not, when it cannot: then the installer updates it."),
      })
      .describe("Whether this server can install releases itself.") satisfies z.ZodType<SelfUpdate>,
  );

  const S_Status = registry.register(
    "Status",
    z.enum(["pending", "running", "done", "failed"]) satisfies z.ZodType<Status>,
  );

  const S_Step = registry.register(
    "Step",
    z.object({
      id: S_StepId,
      label: z.string(),
      status: S_Status,
      progress: z.int().min(0).openapi({ format: "int32", description: "0 to 100." }),
      detail: z.string(),
    }) satisfies z.ZodType<Step>,
  );

  const S_SetupState = registry.register(
    "SetupState",
    z.object({
      phase: S_Phase,
      steps: z.array(S_Step),
      done: z.boolean(),
      needs: optionRef(S_Need),
      // `Option<String>` skipped when `None`: never `null` in an answer, though utoipa wrote it nullable.
      pairing_code: (
        z.string().nullable().optional() as unknown as z.ZodOptional<z.ZodString>
      ).describe("Only in answers to requests that carry the setup token."),
    }) satisfies z.ZodType<SetupState>,
  );

  /// `#[serde(default)]` on the container: utoipa wrote each field's default and left them out of `required`.
  const S_UpdateSettings = registry.register(
    "UpdateSettings",
    z
      .object({
        auto_install: z
          .boolean()
          .default(false)
          .describe("Install a new release without asking, in the maintenance window. Off by default."),
        check: z.boolean().default(true).describe("Look for a new release on a schedule."),
        check_every_hours: z
          .int()
          .min(0)
          .default(6)
          .openapi({ format: "int32", description: "Hours between checks, 1 to 24." }),
        window: z
          .string()
          .default("03:00")
          .describe(
            "The maintenance window's start, `HH:MM` in the server's local time: automatic installs start within the hour\nafter it.",
          ),
      })
      .describe("How the server looks for and installs updates.") satisfies z.ZodType<UpdateSettings>,
  );

  /// `UpdateView`; `run.phase` refers to setup's `Phase` as the v0.2.5 document does.
  const S_UpdateView = registry.register(
    "UpdateView",
    z
      .object({
        current: z.string().describe("The version this server runs."),
        available: z.boolean().describe("Whether `latest` is newer than `current`."),
        installable: z.boolean().describe("Whether Update now can install `latest`."),
        source: z
          .string()
          .describe(
            "Where releases come from: GitHub Releases, or the `OMZ_RELEASE_BASE` or `OMZ_RELEASE_API` given.",
          ),
        self_update: S_SelfUpdate,
        settings: S_UpdateSettings,
        blocked: option(z.string()).describe(
          "Why `latest` needs the installer, or why this server cannot update itself.",
        ),
        check_error: option(z.string()).describe(
          "Why the last check failed; `latest` is then what an earlier check found.",
        ),
        checked_at: option(z.iso.datetime()),
        latest: optionRef(
          S_LatestView.openapi({
            description: "The latest release the last check found; null before the first check.",
          }),
        ),
        next_check: option(z.iso.datetime()).describe(
          "When the next scheduled check runs; null with automatic checks off.",
        ),
        run: optionRef(S_RunView.openapi({ description: "The update running or last run." })),
      })
      .describe("The server's version, the latest release, the update running or last run, and the settings."),
  );

  // Operations.

  registry.registerPath({
    method: "post",
    path: "/api/setup/admin",
    tags: ["setup"],
    summary: "Create the first admin, finish setup and get an API key and a session",
    operationId: "setup.admin",
    request: {
      body: {
        content: {
          "application/json": { schema: S_AdminInput },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The admin's API key and session", content: { "application/json": { schema: S_AdminCreated } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/setup/database",
    tags: ["setup"],
    summary: "Give the PostgreSQL connection string; the server checks it, creates its schemas and migrates",
    operationId: "setup.database",
    request: {
      body: {
        content: {
          "application/json": { schema: S_DatabaseInput },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "Setup progress", content: { "application/json": { schema: S_SetupState } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/setup/domain",
    tags: ["setup"],
    summary: "Set the server's domain, which turns on Let's Encrypt certificates, or skip with null",
    operationId: "setup.domain",
    request: {
      body: {
        content: {
          "application/json": { schema: S_DomainInput },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "Setup progress", content: { "application/json": { schema: S_SetupState } } },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/setup/events",
    tags: ["setup"],
    summary: "Stream the setup progress as server-sent events, one per change",
    operationId: "setup.events",
    responses: {
      "200": { description: "Event stream of setup progress objects", content: { "text/event-stream": { schema: S_SetupState } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/setup/retry",
    tags: ["setup"],
    summary: "Run a failed step again; input steps wait for their input again",
    operationId: "setup.retry",
    request: {
      body: {
        content: {
          "application/json": { schema: S_RetryInput },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "Setup progress", content: { "application/json": { schema: S_SetupState } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/setup/sso",
    tags: ["setup"],
    summary: "Turn on Google sign-in with an OAuth client, or skip with null; Google needs a domain",
    operationId: "setup.sso",
    request: {
      body: {
        content: {
          "application/json": { schema: S_SsoInput },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "Setup progress", content: { "application/json": { schema: S_SetupState } } },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/setup/state",
    tags: ["setup"],
    summary: "Read the setup progress; with the setup token it includes the pairing code",
    operationId: "setup.state",
    responses: {
      "200": { description: "Setup progress", content: { "application/json": { schema: S_SetupState } } },
    },
  });

  registry.registerPath({
    method: "put",
    path: "/api/v1/server/certificate",
    tags: ["server"],
    summary: "Use your own certificate for the DNS names it covers, e.g. on a private network",
    description: "Checks that the chain parses, the key matches, it has not expired and names a DNS name (wildcards cover one label). It answers at once, without a restart, for the names it covers, instead of Let's Encrypt. Connections by address keep the pinned certificate, so pinned clients are unaffected.",
    operationId: "server.certificate.set",
    request: {
      body: {
        content: {
          "application/json": { schema: S_CertificateInput },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "Domain and certificates", content: { "application/json": { schema: S_DomainView } } },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/server/certificate",
    tags: ["server"],
    summary: "Stop using the uploaded certificate; its names go back to Let's Encrypt or the pinned certificate",
    description: "Idempotent; nothing happens when there is none.",
    operationId: "server.certificate.remove",
    responses: {
      "200": { description: "Domain and certificates", content: { "application/json": { schema: S_DomainView } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/server/certificate/pinned/rotate",
    tags: ["server"],
    summary: "Replace the pinned self-signed certificate with a new one; every paired client must pin the new fingerprint",
    description: "The pinned certificate, which connections by address get, keeps its fingerprint across restarts and address changes; only this replaces it. The new one names the server's current addresses and is served from the next connection on, without a restart. `fingerprint` in the answer is the new pin. Desktop apps, phones and CLI profiles that pinned the old one stop connecting until they pair or log in again. 409 `pinned_certificate_configured` when `tls_cert` and `tls_key` in server.toml set the pinned certificate.",
    operationId: "server.certificate.rotate_pinned",
    "x-omz-destructive": true,
    responses: {
      "200": { description: "Domain and certificates", content: { "application/json": { schema: S_DomainView } } },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/server/domain",
    tags: ["server"],
    summary: "Show the server's domain, certificate status, Google sign-in and service hosts",
    description: "Read-only. `status` is `none` without a domain, else the domain certificate's state (`issuing`, `active`, `error`). `certificate` is what browsers get: source, names, issuer, expiry. `apply` follows the background job that moves the bundled services after a change.",
    operationId: "server.domain.show",
    responses: {
      "200": { description: "Domain and certificates", content: { "application/json": { schema: S_DomainView } } },
    },
  });

  registry.registerPath({
    method: "put",
    path: "/api/v1/server/domain",
    tags: ["server"],
    summary: "Set or change the server's domain; certificates come from Let's Encrypt without a restart",
    description: "Runs the preflight first (409 `domain_not_ready` with the advice) unless `skip_checks`. Then serves the domain on 443 and asks for its certificates at once; sign-in, passwords and chat move to `https://<domain>` in the background (`apply`). Answers 202 when something changed, 200 when the domain was already set. Connections by address keep the pinned certificate.",
    operationId: "server.domain.set",
    request: {
      body: {
        content: {
          "application/json": { schema: S_DomainInput },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "Already set", content: { "application/json": { schema: S_DomainView } } },
      "202": { description: "Change started", content: { "application/json": { schema: S_DomainView } } },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/server/domain",
    tags: ["server"],
    summary: "Remove the domain: back to the address and the pinned self-signed certificate",
    description: "Idempotent. Stops serving 443, moves the services back to the address in the background and turns off services that need the domain (Meetings). Without a domain it answers 200, or 202 when it runs a failed move of the services again. Refused with 409 `google_needs_domain` while Google sign-in is on: remove it first with server.google.remove.",
    operationId: "server.domain.remove",
    responses: {
      "200": { description: "There was no domain", content: { "application/json": { schema: S_DomainView } } },
      "202": { description: "Removal started", content: { "application/json": { schema: S_DomainView } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/server/domain/check",
    tags: ["server"],
    summary: "Check that a domain points to this server and that port 443 is reachable, with plain-language advice",
    description: "Read-only preflight: resolves the domain's A/AAAA records and compares them with this server's addresses, tries port 443, and checks each service host. `ready` says whether `server.domain.set` will accept it; `advice` lists what to fix, including an sslip.io name for trials without DNS.",
    operationId: "server.domain.check",
    "x-omz-read-only": true,
    request: {
      body: {
        content: {
          "application/json": { schema: S_CheckInput },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "Preflight result", content: { "application/json": { schema: S_Check } } },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/server/hostnames",
    tags: ["server"],
    summary: "List services with a host of their own: <prefix>.<domain>, or their dedicated port without a domain",
    operationId: "server.hostnames.list",
    responses: {
      "200": { description: "Service hosts", content: { "application/json": { schema: z.array(S_HostnameView) } } },
    },
  });

  registry.registerPath({
    method: "put",
    path: "/api/v1/server/hostnames/{service}",
    tags: ["server"],
    summary: "Give a service its own host: <prefix>.<domain> with its own certificate, or a dedicated port",
    description: "Idempotent. The server reverse-proxies the host (websockets included) to `upstream` with the original Host and X-Forwarded-Proto/Host/For; the service does its own sign-in. With a domain, the name needs a DNS record (one `*.<domain>` record covers every service). 409 `hostname_taken` when another service has the prefix or port.",
    operationId: "server.hostnames.set",
    request: {
      params: z.object({
        "service": z.string().openapi({ param: {"description":"The service's id, e.g. `erp`"} }),
      }),
      body: {
        content: {
          "application/json": { schema: S_HostnameInput },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "The service host", content: { "application/json": { schema: S_HostnameView } } },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/server/hostnames/{service}",
    tags: ["server"],
    summary: "Stop serving a service at its own host and port",
    description: "Idempotent; answers 204 whether or not the service had a host.",
    operationId: "server.hostnames.remove",
    request: {
      params: z.object({
        "service": z.string().openapi({ param: {"description":"The service's id"} }),
      }),
    },
    responses: {
      "204": { description: "Removed" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/server/runtime",
    tags: ["server"],
    summary: "Show where the bundled services run on K3s, their health, images and the last rollout",
    operationId: "server.runtime.show",
    responses: {
      "200": { description: "", content: { "application/json": { schema: S_RuntimeView } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/server/runtime/reconcile",
    tags: ["server"],
    summary: "Apply the current settings and pinned images to every bundled service (admin)",
    description: "Replaces only the services whose settings or images differ, pulling images first, and waits until each is healthy; data is kept. Runs in the background: follow `rollout` in server.runtime.show. While another rollout runs, this one waits for it and then runs; `rollout.queued` lists the waiting ones.",
    operationId: "server.runtime.reconcile",
    responses: {
      "202": { description: "", content: { "application/json": { schema: S_RuntimeView } } },
      "409": { description: "setup_incomplete while the services are still being set up" },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/server/runtime/services/{service}/logs",
    tags: ["server"],
    summary: "Read the last lines a bundled service wrote (admin)",
    operationId: "server.runtime.logs",
    request: {
      params: z.object({
        "service": z.string().openapi({ param: {"description":"keycloak, vaultwarden or zulip"} }),
      }),
      query: LogQuerySchema,
    },
    responses: {
      "200": { description: "", content: { "application/json": { schema: S_Logs } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/server/runtime/services/{service}/restart",
    tags: ["server"],
    summary: "Replace one bundled service with a fresh container or pod, keeping its data (admin)",
    description: "Runs in the background: follow `rollout` in server.runtime.show. While another rollout runs, this one waits for it and then runs, so restarts asked for one after another run in that order; `rollout.queued` lists the waiting ones.",
    operationId: "server.runtime.restart",
    request: {
      params: z.object({
        "service": z.string().openapi({ param: {"description":"keycloak, vaultwarden or zulip"} }),
      }),
    },
    responses: {
      "202": { description: "", content: { "application/json": { schema: S_RuntimeView } } },
      "409": { description: "setup_incomplete while the services are still being set up" },
    },
  });

  registry.registerPath({
    method: "put",
    path: "/api/v1/server/sso/google",
    tags: ["server"],
    summary: "Turn on Google sign-in, or change its OAuth client; needs a domain",
    description: "Create a web OAuth client in Google Cloud with the authorized redirect URI shown in `google.redirect_uri` of server.domain.show, then pass its ID and secret. 400 `domain_required` without a domain. The secret is never shown again or written to the audit log.",
    operationId: "server.google.set",
    request: {
      body: {
        content: {
          "application/json": { schema: S_GoogleInput },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "Domain and certificates", content: { "application/json": { schema: S_DomainView } } },
    },
  });

  registry.registerPath({
    method: "delete",
    path: "/api/v1/server/sso/google",
    tags: ["server"],
    summary: "Turn off Google sign-in; people sign in with passwords or passkeys",
    description: "Idempotent. Accounts created through Google stay; they sign in another way.",
    operationId: "server.google.remove",
    responses: {
      "200": { description: "Domain and certificates", content: { "application/json": { schema: S_DomainView } } },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/server/update",
    tags: ["server"],
    summary: "Show the version this server runs, the latest release, the update running or last run and the update settings (admin)",
    description: "`latest` is what the last check found; `checked_at` says when. `installable` is true when Update now can install it; `blocked` says why not. `run.phase` follows an update: downloading, verifying, unpacking, restarting, health_check, rolling_back, then finished with `run.outcome` done, rolled_back or failed.",
    operationId: "server.update.status",
    responses: {
      "200": { description: "", content: { "application/json": { schema: S_UpdateView } } },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/server/update/apply",
    tags: ["server"],
    summary: "Install the latest release now: download, check, switch, restart; roll back when it does not come up (admin)",
    description: "Checks again first. Installs only a newer release of the same major version that does not ask for the installer. Runs in the background: follow `run` in server.update.status. The server restarts, so requests fail for a few seconds; the new server answers with its version in `/healthz`. When it does not answer within the time allowed (two minutes by default), the previous release runs again and `run.detail` says why.",
    operationId: "server.update.apply",
    request: {
      body: {
        content: {
          "application/json": { schema: z.union([
            S_ApplyRequest,
            z.null(),
          ]) },
        },
      },
    },
    responses: {
      "202": { description: "", content: { "application/json": { schema: S_UpdateView } } },
      "409": { description: "update_running, update_unavailable, update_manual, update_unsupported, update_version_changed or setup_incomplete" },
    },
  });

  registry.registerPath({
    method: "post",
    path: "/api/v1/server/update/check",
    tags: ["server"],
    summary: "Look for a new release now (admin)",
    description: "Asks GitHub Releases, or the release directory in `OMZ_RELEASE_BASE`, for the latest release and answers the status. A failed check keeps what the last one found and says why in `check_error`.",
    operationId: "server.update.check",
    responses: {
      "200": { description: "", content: { "application/json": { schema: S_UpdateView } } },
    },
  });

  registry.registerPath({
    method: "get",
    path: "/api/v1/server/update/settings",
    tags: ["server"],
    summary: "Show how the server looks for and installs updates (admin)",
    operationId: "server.update.settings",
    responses: {
      "200": { description: "", content: { "application/json": { schema: S_UpdateSettings } } },
    },
  });

  registry.registerPath({
    method: "patch",
    path: "/api/v1/server/update/settings",
    tags: ["server"],
    summary: "Change how the server looks for and installs updates (admin)",
    description: "Fields left out stay as they are. `check` turns the scheduled checks on or off; `check_every_hours` is 1 to 24 (6 by default). `auto_install` installs a new release without asking, in the hour after `window` (`HH:MM`, the server's local time, 03:00 by default); it is off by default.",
    operationId: "server.update.settings_set",
    request: {
      body: {
        content: {
          "application/json": { schema: S_SettingsChange },
        },
        required: true,
      },
    },
    responses: {
      "200": { description: "", content: { "application/json": { schema: S_UpdateSettings } } },
      "400": { description: "invalid_hours or invalid_window, naming the field" },
    },
  });

  return registry;
}
