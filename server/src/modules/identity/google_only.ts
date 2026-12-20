//! Google-only sign-in in Keycloak: the realm's browser flow goes straight to Google.
//! Applied live through the admin API; Keycloak needs no restart.

import type { Keycloak } from "./kc.ts";

/// The browser flow that sends every sign-in to Google: a valid Keycloak session cookie, else the Google redirect.
export const GOOGLE_ONLY_FLOW = "google-only";
/// Keycloak's own browser flow: password, passkey and the Google button.
export const STANDARD_FLOW = "browser";
/// The identity provider alias of Google sign-in.
const GOOGLE = "google";
const REDIRECTOR = "identity-provider-redirector";
const COOKIE = "auth-cookie";
const REDIRECTOR_CONFIG = "google-only-redirect";

interface Execution {
  /// The execution as Keycloak sent it, sent back whole when its requirement changes.
  rep: Record<string, unknown>;
  id: string;
  providerId: string | undefined;
  requirement: string | undefined;
  authenticationConfig: string | undefined;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function execution(value: unknown): Execution {
  const rep = record(value);
  return {
    rep,
    id: text(rep["id"]) ?? "",
    providerId: text(rep["providerId"]),
    requirement: text(rep["requirement"]),
    authenticationConfig: text(rep["authenticationConfig"]),
  };
}

async function flowExists(kc: Keycloak): Promise<boolean> {
  const flows = await kc.getJson(kc.url(["authentication", "flows"]), "authentication flow", list);
  return flows.some((flow) => text(record(flow)["alias"]) === GOOGLE_ONLY_FLOW);
}

async function executions(kc: Keycloak): Promise<Execution[]> {
  const url = kc.url(["authentication", "flows", GOOGLE_ONLY_FLOW, "executions"]);
  const found = await kc.getJson(url, "authentication flow", list);
  return found.map(execution);
}

/// Creates the Google-only flow when it is missing, and puts its two steps and the redirect to Google in place.
export async function ensureGoogleOnlyFlow(kc: Keycloak): Promise<void> {
  if (!(await flowExists(kc))) {
    const rep = {
      alias: GOOGLE_ONLY_FLOW,
      builtIn: false,
      description: "Sign-in with Google only",
      providerId: "basic-flow",
      topLevel: true,
    };
    await kc.send(kc.request("POST", kc.url(["authentication", "flows"])).json(rep), "authentication flow");
  }
  let steps = await executions(kc);
  for (const provider of [COOKIE, REDIRECTOR]) {
    if (steps.some((step) => step.providerId === provider)) continue;
    const url = kc.url(["authentication", "flows", GOOGLE_ONLY_FLOW, "executions", "execution"]);
    await kc.send(kc.request("POST", url).json({ provider }), "authentication flow");
  }
  steps = await executions(kc);
  for (const step of steps) {
    if (step.providerId !== COOKIE && step.providerId !== REDIRECTOR) continue;
    if (step.requirement !== "ALTERNATIVE") {
      const url = kc.url(["authentication", "flows", GOOGLE_ONLY_FLOW, "executions"]);
      await kc.send(kc.request("PUT", url).json({ ...step.rep, requirement: "ALTERNATIVE" }), "authentication flow");
    }
    if (step.providerId !== REDIRECTOR) continue;
    const config = { alias: REDIRECTOR_CONFIG, config: { defaultProvider: GOOGLE } };
    if (step.authenticationConfig === undefined) {
      const url = kc.url(["authentication", "executions", step.id, "config"]);
      await kc.send(kc.request("POST", url).json(config), "authentication flow");
    } else {
      const url = kc.url(["authentication", "config", step.authenticationConfig]);
      await kc.send(kc.request("PUT", url).json({ id: step.authenticationConfig, ...config }), "authentication flow");
    }
  }
}

/// The realm's browser flow.
export async function browserFlow(kc: Keycloak): Promise<string | undefined> {
  const realm = await kc.getJson(kc.url([]), "realm", record);
  return text(realm["browserFlow"]);
}

/// Whether every browser sign-in goes to Google.
export async function googleOnlyActive(kc: Keycloak): Promise<boolean> {
  return (await browserFlow(kc)) === GOOGLE_ONLY_FLOW;
}

async function bindBrowserFlow(kc: Keycloak, alias: string): Promise<void> {
  await kc.send(kc.request("PUT", kc.url([])).json({ browserFlow: alias }), "realm");
}

/// Sends every browser sign-in to Google: Keycloak offers no password or passkey form.
/// Keycloak sessions already open stay signed in.
export async function enableGoogleOnly(kc: Keycloak): Promise<void> {
  await ensureGoogleOnlyFlow(kc);
  await bindBrowserFlow(kc, GOOGLE_ONLY_FLOW);
}

/// Gives the realm `flow` back, Keycloak's own browser flow by default: password, passkey and Google sign-in.
/// The Google-only flow stays in the realm, unused.
export async function disableGoogleOnly(kc: Keycloak, flow: string = STANDARD_FLOW): Promise<void> {
  await bindBrowserFlow(kc, flow);
}
