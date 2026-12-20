//! The first Google sign-in under the lock, in Keycloak: no Keycloak page at all.
//! A new person gets an account without the review-profile form.
//! A person who already has an account with the same email is linked to it, never given a second one.
//! Applied live through the admin API; Keycloak needs no restart.

import type { Keycloak } from "./kc.ts";

/// The first-broker-login flow of the lock.
export const FIRST_LOGIN_FLOW = "google-only first login";
const CREATE_OR_LINK = "google-only create or link";
const EXISTING = "google-only existing account";
const REVIEW_CONFIG = "google-only no review";

/// Each flow, the steps it holds and the requirement of each, in order. A name in `sub` is a subflow.
const LAYOUT: readonly { flow: string; steps: readonly { provider?: string; sub?: string; requirement: string }[] }[] = [
  {
    flow: FIRST_LOGIN_FLOW,
    steps: [
      { provider: "idp-review-profile", requirement: "REQUIRED" },
      { sub: CREATE_OR_LINK, requirement: "REQUIRED" },
    ],
  },
  {
    flow: CREATE_OR_LINK,
    steps: [
      { provider: "idp-create-user-if-unique", requirement: "ALTERNATIVE" },
      { sub: EXISTING, requirement: "ALTERNATIVE" },
    ],
  },
  {
    flow: EXISTING,
    steps: [
      // Create-user-if-unique already found the account with this email; auto-link signs in as it.
      { provider: "idp-auto-link", requirement: "REQUIRED" },
    ],
  },
];

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/// The executions of `flow`, nested ones included, as Keycloak lists them.
async function executions(kc: Keycloak, flow: string): Promise<Record<string, unknown>[]> {
  const url = kc.url(["authentication", "flows", flow, "executions"]);
  return (await kc.getJson(url, "authentication flow", list)).map(record);
}

/// The steps directly in `flow` (level 0 of its own listing).
async function direct(kc: Keycloak, flow: string): Promise<Record<string, unknown>[]> {
  return (await executions(kc, flow)).filter((step) => step["level"] === 0);
}

/// Creates the lock's first-broker-login flow when it is missing and puts every step in place; running it again changes nothing.
export async function ensureFirstLoginFlow(kc: Keycloak): Promise<void> {
  const flows = await kc.getJson(kc.url(["authentication", "flows"]), "authentication flow", list);
  if (!flows.some((flow) => text(record(flow)["alias"]) === FIRST_LOGIN_FLOW)) {
    const rep = { alias: FIRST_LOGIN_FLOW, builtIn: false, description: "First Google sign-in under the lock", providerId: "basic-flow", topLevel: true };
    await kc.send(kc.request("POST", kc.url(["authentication", "flows"])).json(rep), "authentication flow");
  }
  for (const { flow, steps } of LAYOUT) {
    for (const step of steps) {
      const have = await direct(kc, flow);
      const found = have.some((one) =>
        step.sub === undefined ? one["providerId"] === step.provider : one["displayName"] === step.sub && one["authenticationFlow"] === true,
      );
      if (found) continue;
      if (step.sub === undefined) {
        const url = kc.url(["authentication", "flows", flow, "executions", "execution"]);
        await kc.send(kc.request("POST", url).json({ provider: step.provider }), "authentication flow");
      } else {
        const url = kc.url(["authentication", "flows", flow, "executions", "flow"]);
        const body = { alias: step.sub, type: "basic-flow", provider: "registration-page-form", description: "" };
        await kc.send(kc.request("POST", url).json(body), "authentication flow");
      }
    }
    // A step this layout does not hold, such as one an earlier version added, goes.
    for (const have of await direct(kc, flow)) {
      const wanted = steps.some((step) =>
        step.sub === undefined ? have["providerId"] === step.provider : have["displayName"] === step.sub && have["authenticationFlow"] === true,
      );
      if (wanted) continue;
      await kc.send(kc.request("DELETE", kc.url(["authentication", "executions", text(have["id"]) ?? ""])), "authentication flow");
    }
    for (const step of steps) {
      const one = (await direct(kc, flow)).find((have) =>
        step.sub === undefined ? have["providerId"] === step.provider : have["displayName"] === step.sub,
      );
      if (one === undefined) continue;
      if (one["requirement"] !== step.requirement) {
        const url = kc.url(["authentication", "flows", flow, "executions"]);
        await kc.send(kc.request("PUT", url).json({ ...one, requirement: step.requirement }), "authentication flow");
      }
      if (step.provider !== "idp-review-profile") continue;
      // No review-profile form: Google already gave the name and the email.
      const config = { alias: REVIEW_CONFIG, config: { "update.profile.on.first.login": "off" } };
      const id = text(one["authenticationConfig"]);
      if (id === undefined) {
        const url = kc.url(["authentication", "executions", text(one["id"]) ?? "", "config"]);
        await kc.send(kc.request("POST", url).json(config), "authentication flow");
      } else {
        await kc.send(kc.request("PUT", kc.url(["authentication", "config", id])).json({ id, ...config }), "authentication flow");
      }
    }
  }
}
