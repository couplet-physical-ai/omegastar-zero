import { describe, expect, test } from "bun:test";

import "./test-support.ts";

import { Sso, clientRep, hasMapper, mapper, oidcBase, publicKeycloak, redirectUri } from "./sso.ts";

describe("sso", () => {
  test("the client is confidential without pkce", () => {
    const rep = clientRep("https://erp.example.com/", "s3cret") as {
      clientId: string;
      publicClient: boolean;
      secret: string;
      directAccessGrantsEnabled: boolean;
      attributes: Record<string, string>;
      redirectUris: string[];
      webOrigins: string[];
      baseUrl: string;
      protocolMappers: unknown[];
    };
    expect(rep.clientId).toBe("omz-erp");
    expect(rep.publicClient).toBe(false);
    expect(rep.secret).toBe("s3cret");
    expect(rep.directAccessGrantsEnabled).toBe(false);
    expect(rep.attributes["pkce.code.challenge.method"]).toBeUndefined();
    expect(rep.redirectUris[0]).toBe(
      "https://erp.example.com/api/method/frappe.integrations.oauth2_logins.custom/omz",
    );
    expect(rep.webOrigins[0]).toBe("https://erp.example.com");
    expect(rep.baseUrl).toBe("https://erp.example.com/app");
    expect(rep.protocolMappers[0]).toEqual(mapper());
    const config = mapper().config as Record<string, string>;
    expect(config["claim.name"]).toBe("omz_roles");
    expect(config["userinfo.token.claim"]).toBe("true");
  });

  test("addresses", () => {
    expect(redirectUri("https://h")).toBe("https://h/api/method/frappe.integrations.oauth2_logins.custom/omz");
    expect(oidcBase("http://127.0.0.1:8180/kc/", "omz")).toBe(
      "http://127.0.0.1:8180/kc/realms/omz/protocol/openid-connect",
    );
    expect(publicKeycloak("https://omz.example.com/", "http://x/kc")).toBe("https://omz.example.com/kc");
    expect(publicKeycloak("", "http://x/kc/")).toBe("http://x/kc");
    expect(publicKeycloak(null, "http://x/kc")).toBe("http://x/kc");
  });

  test("mappers are found by name", () => {
    expect(hasMapper([{ name: "omz roles" }])).toBe(true);
    expect(hasMapper([{ name: "email" }])).toBe(false);
    expect(hasMapper([])).toBe(false);
    const sso = new Sso({ clientId: "omz-erp", clientSecret: "s", baseUrl: "b", authorizeUrl: "a" });
    const body = sso.json();
    expect(body.authorize_url).toBe("a");
    expect(body.label).toBe("Omegastar Zero");
  });
});
