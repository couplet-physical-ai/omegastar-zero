import { afterAll, describe, expect, test } from "bun:test";

import { type AppState, Config } from "../../core/index.ts";
import { testState } from "../../core/testing.ts";
import { disableGoogleOnly, enableGoogleOnly, GOOGLE_ONLY_FLOW, googleOnlyActive } from "./google_only.ts";
import { Keycloak } from "./kc.ts";

const servers: { stop(force?: boolean): unknown }[] = [];
afterAll(() => {
  for (const server of servers) server.stop(true);
});

interface Step {
  id: string;
  providerId: string;
  requirement: string;
  priority: number;
  authenticationConfig?: string;
}

/// A Keycloak realm `r` with the admin API for flows, executions, their configs and the realm's browser flow.
function fakeRealm(): { state: AppState; realm: { browserFlow: string; flows: string[]; steps: Step[]; configs: Map<string, unknown>; writes: number } } {
  const realm = { browserFlow: "browser", flows: ["browser", "direct grant"], steps: [] as Step[], configs: new Map<string, unknown>(), writes: 0 };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const method = request.method;
      if (pathname === "/kc/realms/r/protocol/openid-connect/token") {
        return Response.json({ access_token: "tok", expires_in: 300 });
      }
      const body = method === "GET" ? undefined : ((await request.json()) as Record<string, unknown>);
      if (method !== "GET") realm.writes += 1;
      const admin = "/kc/admin/realms/r";
      if (pathname === admin && method === "GET") return Response.json({ realm: "r", browserFlow: realm.browserFlow });
      if (pathname === admin && method === "PUT") {
        realm.browserFlow = String(body?.["browserFlow"]);
        return new Response(null, { status: 204 });
      }
      if (pathname === `${admin}/authentication/flows` && method === "GET") {
        return Response.json(realm.flows.map((alias) => ({ id: alias, alias })));
      }
      if (pathname === `${admin}/authentication/flows` && method === "POST") {
        realm.flows.push(String(body?.["alias"]));
        return new Response(null, { status: 201 });
      }
      const flow = `${admin}/authentication/flows/${GOOGLE_ONLY_FLOW}/executions`;
      if (pathname === flow && method === "GET") return Response.json(realm.steps);
      if (pathname === flow && method === "PUT") {
        const step = realm.steps.find((s) => s.id === body?.["id"]);
        if (step === undefined || body?.["priority"] !== step.priority) return new Response(null, { status: 400 });
        step.requirement = String(body?.["requirement"]);
        return new Response(null, { status: 204 });
      }
      if (pathname === `${flow}/execution` && method === "POST") {
        const id = `e${realm.steps.length + 1}`;
        realm.steps.push({ id, providerId: String(body?.["provider"]), requirement: "DISABLED", priority: realm.steps.length * 10 });
        return new Response(null, { status: 201 });
      }
      const config = /^\/kc\/admin\/realms\/r\/authentication\/executions\/([^/]+)\/config$/.exec(pathname);
      if (config && method === "POST") {
        const step = realm.steps.find((s) => s.id === config[1]);
        if (step === undefined) return new Response(null, { status: 404 });
        step.authenticationConfig = `c-${step.id}`;
        realm.configs.set(step.authenticationConfig, body?.["config"]);
        return new Response(null, { status: 201 });
      }
      const put = /^\/kc\/admin\/realms\/r\/authentication\/config\/([^/]+)$/.exec(pathname);
      if (put && method === "PUT") {
        realm.configs.set(put[1] ?? "", body?.["config"]);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    },
  });
  servers.push(server);
  const config = Config.default();
  config.keycloak = { url: `http://127.0.0.1:${server.port}/kc` };
  return { state: testState([], { config }), realm };
}

describe("google-only sign-in", () => {
  test("turning it on binds a flow of the session cookie or the Google redirect, and off gives the standard flow back", async () => {
    const { state, realm } = fakeRealm();
    const kc = await Keycloak.service(state, "r", "s");
    expect(await googleOnlyActive(kc)).toBe(false);
    await enableGoogleOnly(kc);
    expect(realm.browserFlow).toBe(GOOGLE_ONLY_FLOW);
    expect(realm.flows).toContain(GOOGLE_ONLY_FLOW);
    expect(realm.steps.map((s) => [s.providerId, s.requirement])).toEqual([
      ["auth-cookie", "ALTERNATIVE"],
      ["identity-provider-redirector", "ALTERNATIVE"],
    ]);
    const redirector = realm.steps[1]?.authenticationConfig ?? "";
    expect(realm.configs.get(redirector)).toEqual({ defaultProvider: "google" });
    expect(await googleOnlyActive(kc)).toBe(true);
    // A second time changes nothing but the binding.
    const writes = realm.writes;
    await enableGoogleOnly(kc);
    expect(realm.steps).toHaveLength(2);
    expect(realm.writes - writes).toBe(2); // the redirect config is written again, then the realm
    await disableGoogleOnly(kc);
    expect(realm.browserFlow).toBe("browser");
    expect(await googleOnlyActive(kc)).toBe(false);
  });
});
