// The slice of the Bitwarden client API that Passwords uses, spoken through the server's /vault proxy.

import { type Kdf, fromBase64 } from "./crypto";

export interface HttpResponse {
  status: number;
  text: string;
}

/** Sends one request to a path under the vault base; `body` is already encoded. */
export type Http = (method: string, path: string, headers: Record<string, string>, body?: string) => Promise<HttpResponse>;

export class VaultError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "VaultError";
    this.status = status;
  }
}

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  Key: string;
  PrivateKey: string;
}

/** Ciphers as Bitwarden stores them: every user-visible string is an EncString. */
export interface CipherJson {
  id: string;
  type: number;
  organizationId: string | null;
  collectionIds?: string[];
  key?: string | null;
  name: string;
  notes: string | null;
  favorite?: boolean;
  login?: {
    username: string | null;
    password: string | null;
    totp?: string | null;
    uris?: { uri: string | null; match?: number | null }[] | null;
  } | null;
  fields?: { type: number; name: string | null; value: string | null; linkedId?: number | null }[] | null;
  passwordHistory?: { password: string; lastUsedDate: string }[] | null;
  attachments?: AttachmentJson[] | null;
  revisionDate?: string;
  deletedDate?: string | null;
}

/** A file on a cipher. `key` wraps the file's own key with the cipher's key; old clients left it out. */
export interface AttachmentJson {
  id: string;
  fileName: string | null;
  key?: string | null;
  size?: string | number | null;
  url?: string | null;
}

export interface ProfileOrganization {
  id: string;
  name: string;
  key: string;
  type: number;
  status: number;
}

export interface SyncJson {
  profile: {
    id: string;
    email: string;
    name: string | null;
    key: string;
    privateKey: string;
    organizations: ProfileOrganization[];
  };
  collections: { id: string; organizationId: string; name: string }[];
  ciphers: CipherJson[];
}

export interface OrgMember {
  id: string;
  userId: string | null;
  email: string;
  name: string | null;
  status: number;
  type: number;
}

/** Organization membership states. */
export const MemberStatus = { Invited: 0, Accepted: 1, Confirmed: 2 } as const;
export const CipherType = { Login: 1, SecureNote: 2 } as const;

const FORM = "application/x-www-form-urlencoded";
const JSON_TYPE = "application/json";

function describe(status: number, text: string): string {
  try {
    const body = JSON.parse(text) as { message?: string; error_description?: string; ErrorModel?: { Message?: string } };
    return body.message ?? body.error_description ?? body.ErrorModel?.Message ?? `vault answered ${status}`;
  } catch {
    return text.trim().startsWith("<") || !text.trim() ? `vault answered ${status}` : text.trim().slice(0, 200);
  }
}

export function parseKdf(body: { kdf?: number; kdfIterations?: number; kdfMemory?: number | null; kdfParallelism?: number | null }): Kdf {
  if (body.kdf === 1) {
    return {
      type: "argon2id",
      iterations: body.kdfIterations ?? 3,
      memory: body.kdfMemory ?? 64,
      parallelism: body.kdfParallelism ?? 4,
    };
  }
  return { type: "pbkdf2", iterations: body.kdfIterations ?? 600_000 };
}

export function kdfFields(kdf: Kdf): Record<string, number | null> {
  return kdf.type === "pbkdf2"
    ? { kdf: 0, kdfIterations: kdf.iterations, kdfMemory: null, kdfParallelism: null }
    : { kdf: 1, kdfIterations: kdf.iterations, kdfMemory: kdf.memory, kdfParallelism: kdf.parallelism };
}

export interface Registration {
  email: string;
  name: string;
  masterPasswordHash: string;
  key: string;
  kdf: Kdf;
  publicKey: string;
  encryptedPrivateKey: string;
}

/**
 * Talks to Vaultwarden. `authHeader` names the header that carries the access token:
 * `X-Vault-Authorization` through the server's proxy, `Authorization` when talking to Vaultwarden directly.
 */
export class VaultApi {
  private token: string | null = null;
  private refreshToken: string | null = null;
  private readonly http: Http;
  private readonly authHeader: string;

  constructor(http: Http, authHeader = "X-Vault-Authorization") {
    this.http = http;
    this.authHeader = authHeader;
  }

  private async send(method: string, path: string, body?: unknown, auth = true): Promise<string> {
    const headers: Record<string, string> = { Accept: JSON_TYPE };
    if (body !== undefined) headers["Content-Type"] = JSON_TYPE;
    if (auth && this.token) headers[this.authHeader] = `Bearer ${this.token}`;
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    let response = await this.http(method, path, headers, encoded);
    if (response.status === 401 && auth && this.refreshToken) {
      await this.refresh();
      response = await this.http(method, path, { ...headers, [this.authHeader]: `Bearer ${this.token}` }, encoded);
    }
    if (response.status < 200 || response.status >= 300) throw new VaultError(response.status, describe(response.status, response.text));
    return response.text;
  }

  private async json<T>(method: string, path: string, body?: unknown, auth = true): Promise<T> {
    const text = await this.send(method, path, body, auth);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  private async form(body: Record<string, string>): Promise<TokenResponse> {
    const response = await this.http(
      "POST",
      "/identity/connect/token",
      { Accept: JSON_TYPE, "Content-Type": FORM },
      new URLSearchParams(body).toString(),
    );
    if (response.status !== 200) throw new VaultError(response.status, describe(response.status, response.text));
    const tokens = JSON.parse(response.text) as TokenResponse;
    this.token = tokens.access_token;
    this.refreshToken = tokens.refresh_token;
    return tokens;
  }

  async prelogin(email: string): Promise<Kdf> {
    return parseKdf(await this.json("POST", "/identity/accounts/prelogin", { email }, false));
  }

  /** Registers an invited email: with mail off, Vaultwarden returns the verification token in the response. */
  async register(registration: Registration): Promise<void> {
    const text = await this.send(
      "POST",
      "/identity/accounts/register/send-verification-email",
      { email: registration.email, name: registration.name, receiveMarketingEmails: false },
      false,
    );
    const token = text.trim().startsWith('"') ? (JSON.parse(text) as string) : text.trim();
    if (!token) throw new VaultError(409, "the vault sent the verification by email; it cannot be finished here");
    await this.send(
      "POST",
      "/identity/accounts/register/finish",
      {
        email: registration.email,
        name: registration.name,
        masterPasswordHash: registration.masterPasswordHash,
        masterPasswordHint: null,
        key: registration.key,
        ...kdfFields(registration.kdf),
        keys: { publicKey: registration.publicKey, encryptedPrivateKey: registration.encryptedPrivateKey },
        emailVerificationToken: token,
      },
      false,
    );
  }

  login(email: string, passwordHash: string, deviceId: string, deviceName: string): Promise<TokenResponse> {
    return this.form({
      grant_type: "password",
      username: email,
      password: passwordHash,
      scope: "api offline_access",
      client_id: "web",
      deviceType: "14",
      deviceIdentifier: deviceId,
      deviceName,
    });
  }

  private async refresh(): Promise<void> {
    await this.form({ grant_type: "refresh_token", client_id: "web", refresh_token: this.refreshToken ?? "" });
  }

  /** The current access token, for a notifications WebSocket. */
  get accessToken(): string | null {
    return this.token;
  }

  logout(): void {
    this.token = null;
    this.refreshToken = null;
  }

  sync(): Promise<SyncJson> {
    return this.json("GET", "/api/sync?excludeDomains=true");
  }

  createCipher(cipher: object): Promise<CipherJson> {
    return this.json("POST", "/api/ciphers", cipher);
  }

  createOrgCipher(cipher: object, collectionIds: string[]): Promise<CipherJson> {
    return this.json("POST", "/api/ciphers/create", { cipher, collectionIds });
  }

  updateCipher(id: string, cipher: object): Promise<CipherJson> {
    return this.json("PUT", `/api/ciphers/${id}`, cipher);
  }

  shareCipher(id: string, cipher: object, collectionIds: string[]): Promise<CipherJson> {
    return this.json("PUT", `/api/ciphers/${id}/share`, { cipher, collectionIds });
  }

  async deleteCipher(id: string): Promise<void> {
    await this.send("DELETE", `/api/ciphers/${id}`);
  }

  createOrganization(body: object): Promise<{ id: string }> {
    return this.json("POST", "/api/organizations", body);
  }

  async createCollection(orgId: string, name: string): Promise<{ id: string }> {
    return this.json("POST", `/api/organizations/${orgId}/collections`, { name, externalId: null, groups: [], users: [] });
  }

  async members(orgId: string): Promise<OrgMember[]> {
    return (await this.json<{ data: OrgMember[] }>("GET", `/api/organizations/${orgId}/users`)).data;
  }

  async invite(orgId: string, emails: string[], collectionIds: string[]): Promise<void> {
    await this.send("POST", `/api/organizations/${orgId}/users/invite`, {
      emails,
      type: 2,
      accessAll: true,
      groups: [],
      permissions: {},
      collections: collectionIds.map((id) => ({ id, readOnly: false, hidePasswords: false, manage: false })),
    });
  }

  async publicKey(userId: string): Promise<Uint8Array> {
    return fromBase64((await this.json<{ publicKey: string }>("GET", `/api/users/${userId}/public-key`)).publicKey);
  }

  async confirm(orgId: string, memberId: string, key: string): Promise<void> {
    await this.send("POST", `/api/organizations/${orgId}/users/${memberId}/confirm`, { key });
  }
}
