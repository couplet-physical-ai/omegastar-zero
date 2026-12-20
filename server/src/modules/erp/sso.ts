// Sign-in to the ERP's own pages uses Omegastar Zero and a confidential Keycloak client.
// Its tokens carry the person's permissions in the `omz_roles` claim.
// The bridge maps those permissions to `ERPNext` roles at every sign-in.

import { type AppState, OmzError, logger, settings, string } from "../../core/index.ts";
import { Keycloak, PUBLIC_URL_SETTING } from "../identity/index.ts";

const log = logger("omz_erp::sso");

// The client id in Keycloak.
export const CLIENT_ID = "omz-erp";
// The provider name in the ERP; it is also the last segment of the redirect path.
export const PROVIDER = "omz";
const MAPPER = "omz roles";

// The Social Login Key the bridge writes.
export class Sso {
  clientId: string;
  clientSecret: string;
  // Where the ERP's server reaches Keycloak's `OpenID` endpoints.
  baseUrl: string;
  // Where browsers go to sign in.
  authorizeUrl: string;

  constructor(fields: { clientId: string; clientSecret: string; baseUrl: string; authorizeUrl: string }) {
    this.clientId = fields.clientId;
    this.clientSecret = fields.clientSecret;
    this.baseUrl = fields.baseUrl;
    this.authorizeUrl = fields.authorizeUrl;
  }

  json(): Record<string, unknown> {
    return {
      authorize_url: this.authorizeUrl,
      base_url: this.baseUrl,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      label: "Omegastar Zero",
    };
  }
}

// Rust's `str::trim_end_matches('/')`.
function trimSlashes(text: string): string {
  return text.replace(/\/+$/u, "");
}

// Where the ERP sends people back after they signed in.
export function redirectUri(erpUrl: string): string {
  return `${trimSlashes(erpUrl)}/api/method/frappe.integrations.oauth2_logins.custom/${PROVIDER}`;
}

// The Keycloak client for the ERP at `erpUrl`, with `secret`.
export function clientRep(erpUrl: string, secret: string): Record<string, unknown> {
  const base = trimSlashes(erpUrl);
  return {
    attributes: { "post.logout.redirect.uris": `${base}/*` },
    baseUrl: `${base}/app`,
    clientAuthenticatorType: "client-secret",
    clientId: CLIENT_ID,
    directAccessGrantsEnabled: false,
    enabled: true,
    frontchannelLogout: true,
    implicitFlowEnabled: false,
    name: "ERP",
    protocol: "openid-connect",
    protocolMappers: [mapper()],
    publicClient: false,
    redirectUris: [redirectUri(base)],
    rootUrl: base,
    secret,
    serviceAccountsEnabled: false,
    standardFlowEnabled: true,
    webOrigins: [base],
  };
}

// Realm roles, effective ones included, as the `omz_roles` claim of every token and of userinfo.
export function mapper(): Record<string, unknown> {
  return {
    config: {
      "access.token.claim": "true",
      "claim.name": "omz_roles",
      "id.token.claim": "true",
      "introspection.token.claim": "true",
      "jsonType.label": "String",
      multivalued: "true",
      "userinfo.token.claim": "true",
    },
    consentRequired: false,
    name: MAPPER,
    protocol: "openid-connect",
    protocolMapper: "oidc-usermodel-realm-role-mapper",
  };
}

// `<keycloak>/realms/<realm>/protocol/openid-connect`.
export function oidcBase(keycloak: string, realm: string): string {
  return `${trimSlashes(keycloak)}/realms/${realm}/protocol/openid-connect`;
}

// The public Keycloak address: the server's public URL with `/kc`, else the configured one.
export function publicKeycloak(publicUrl: string | null, configured: string): string {
  const url = publicUrl === null ? "" : trimSlashes(publicUrl);
  return url !== "" ? `${url}/kc` : trimSlashes(configured);
}

// Creates or updates the client and its claim mapper; returns what the ERP needs to use it.
export async function ensure(state: AppState, erpUrl: string, secret: string): Promise<Sso> {
  const configured = state.config().keycloak.url ?? null;
  if (configured === null) {
    throw OmzError.domain(503, "not_ready", "no Keycloak URL is configured", "Set [keycloak] url in server.toml.");
  }
  const kc = await Keycloak.new(state);
  const rep = clientRep(erpUrl, secret);
  let id: string;
  const existing = await clientId(kc);
  if (existing !== null) {
    await kc.send(kc.request("PUT", kc.url(["clients", existing])).json(rep), "client");
    await ensureMapper(kc, existing);
    id = existing;
  } else {
    const response = await kc.send(kc.request("POST", kc.url(["clients"])).json(rep), "client");
    const location = response.headers.get("location");
    id = location === null ? "" : (location.split("/").pop() ?? "");
  }
  log.info("the ERP sign-in client is set", { client: id });
  const publicUrl =
(await settings.get(state.db().pool(), PUBLIC_URL_SETTING, string())) ?? null;
  return new Sso({
    clientId: CLIENT_ID,
    clientSecret: secret,
    baseUrl: oidcBase(configured, kc.realm()),
    authorizeUrl: `${oidcBase(publicKeycloak(publicUrl, configured), kc.realm())}/auth`,
  });
}

// Removes the client; nothing when there is none.
export async function remove(state: AppState): Promise<void> {
  const kc = await Keycloak.new(state);
  const id = await clientId(kc);
  if (id !== null) {
    await kc.send(kc.request("DELETE", kc.url(["clients", id])), "client");
  }
}

async function clientId(kc: Keycloak): Promise<string | null> {
  const url = kc.url(["clients"]);
  url.searchParams.append("clientId", CLIENT_ID);
  const clients = await kc.getJson<unknown[]>(url, "client");
  const first = clients[0];
  if (first === null || typeof first !== "object") {
    return null;
  }
  const id = (first as Record<string, unknown>).id;
  return typeof id === "string" ? id : null;
}

async function ensureMapper(kc: Keycloak, client: string): Promise<void> {
  const url = kc.url(["clients", client, "protocol-mappers", "models"]);
  const mappers = await kc.getJson<unknown[]>(new URL(url), "client");
  if (hasMapper(mappers)) {
    return;
  }
  await kc.send(kc.request("POST", url).json(mapper()), "client");
}

export function hasMapper(mappers: unknown[]): boolean {
  return mappers.some(
    (m) => m !== null && typeof m === "object" && (m as Record<string, unknown>).name === MAPPER,
  );
}
