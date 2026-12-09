// A signed-in, unlocked vault: keys in memory, items decrypted for display and encrypted before they leave.

import {
  type CipherJson,
  CipherType,
  MemberStatus,
  type Registration,
  type SyncJson,
  VaultApi,
} from "./bitwarden";
import {
  DEFAULT_KDF,
  type Kdf,
  SymmetricKey,
  decrypt,
  decryptText,
  deriveMasterKey,
  encrypt,
  encryptText,
  fromBase64,
  generateKeyPair,
  masterPasswordHash,
  normalizeEmail,
  rsaDecrypt,
  rsaEncrypt,
  stretchMasterKey,
  toBase64,
} from "./crypto";

/** The organization every person shares items through. */
export const SHARED_ORG = "Shared";

export type ItemKind = "login" | "note";

export interface Field {
  type: number;
  name: string;
  value: string;
  linkedId: number | null;
}

/** A decrypted vault item. Fields Passwords does not edit (TOTP, custom fields, history) ride along unchanged. */
export interface Item {
  id: string | null;
  kind: ItemKind;
  organizationId: string | null;
  collectionIds: string[];
  name: string;
  username: string;
  password: string;
  uris: string[];
  notes: string;
  favorite: boolean;
  totp: string;
  fields: Field[];
  history: { password: string; lastUsedDate: string }[];
  revisionDate: string | null;
}

export interface Organization {
  id: string;
  name: string;
  key: SymmetricKey;
  /** 0 owner, 1 admin, 2 user, 3 manager. */
  type: number;
}

export interface Collection {
  id: string;
  organizationId: string;
  name: string;
}

export interface VaultData {
  items: Item[];
  organizations: Organization[];
  collections: Collection[];
  /** Items of a type Passwords does not show (cards, identities, keys). */
  hidden: number;
}

export function emptyItem(kind: ItemKind = "login", organizationId: string | null = null): Item {
  return {
    id: null,
    kind,
    organizationId,
    collectionIds: [],
    name: "",
    username: "",
    password: "",
    uris: [],
    notes: "",
    favorite: false,
    totp: "",
    fields: [],
    history: [],
    revisionDate: null,
  };
}

const maybe = async (value: string | null | undefined, key: SymmetricKey): Promise<string> =>
  value ? decryptText(value, key) : "";

const seal = async (value: string, key: SymmetricKey): Promise<string | null> => (value ? encryptText(value, key) : null);

/** Decrypts one cipher with the key of its owner (the user key, or its organization's key). */
export async function decryptCipher(cipher: CipherJson, ownerKey: SymmetricKey): Promise<Item> {
  const key = cipher.key ? SymmetricKey.fromBytes(await decrypt(cipher.key, ownerKey)) : ownerKey;
  const login = cipher.login ?? null;
  const uris = await Promise.all((login?.uris ?? []).map((entry) => maybe(entry.uri, key)));
  return {
    id: cipher.id,
    kind: cipher.type === CipherType.SecureNote ? "note" : "login",
    organizationId: cipher.organizationId ?? null,
    collectionIds: cipher.collectionIds ?? [],
    name: await maybe(cipher.name, key),
    username: await maybe(login?.username, key),
    password: await maybe(login?.password, key),
    uris: uris.filter(Boolean),
    notes: await maybe(cipher.notes, key),
    favorite: cipher.favorite ?? false,
    totp: await maybe(login?.totp, key),
    fields: await Promise.all(
      (cipher.fields ?? []).map(async (field) => ({
        type: field.type,
        name: await maybe(field.name, key),
        value: await maybe(field.value, key),
        linkedId: field.linkedId ?? null,
      })),
    ),
    history: await Promise.all(
      (cipher.passwordHistory ?? []).map(async (entry) => ({
        password: await maybe(entry.password, key),
        lastUsedDate: entry.lastUsedDate,
      })),
    ),
    revisionDate: cipher.revisionDate ?? null,
  };
}

/**
 * Encrypts an item for the Bitwarden API with `key`, the user key or the key of `item.organizationId`.
 * `encryptedFor` is the id of the user whose keys did it, which Vaultwarden checks.
 */
export async function encryptItem(item: Item, key: SymmetricKey, encryptedFor: string): Promise<Record<string, unknown>> {
  const login =
    item.kind === "login"
      ? {
          username: await seal(item.username, key),
          password: await seal(item.password, key),
          totp: await seal(item.totp, key),
          uris: await Promise.all(item.uris.filter(Boolean).map(async (uri) => ({ uri: await encryptText(uri, key), match: null }))),
        }
      : null;
  return {
    type: item.kind === "note" ? CipherType.SecureNote : CipherType.Login,
    organizationId: item.organizationId,
    folderId: null,
    name: await encryptText(item.name || "Untitled", key),
    notes: await seal(item.notes, key),
    favorite: item.favorite,
    reprompt: 0,
    login,
    secureNote: item.kind === "note" ? { type: 0 } : null,
    fields: await Promise.all(
      item.fields.map(async (field) => ({
        type: field.type,
        name: await seal(field.name, key),
        value: await seal(field.value, key),
        linkedId: field.linkedId,
      })),
    ),
    passwordHistory: await Promise.all(
      item.history.map(async (entry) => ({ password: await encryptText(entry.password, key), lastUsedDate: entry.lastUsedDate })),
    ),
    lastKnownRevisionDate: item.revisionDate,
    encryptedFor,
  };
}

/** Builds what `register/finish` needs from a new master password; nothing secret leaves unencrypted. */
export async function makeRegistration(email: string, name: string, password: string, kdf: Kdf = DEFAULT_KDF): Promise<Registration> {
  const masterKey = await deriveMasterKey(password, email, kdf);
  const userKey = SymmetricKey.generate();
  const pair = await generateKeyPair();
  return {
    email: normalizeEmail(email),
    name,
    masterPasswordHash: await masterPasswordHash(masterKey, password),
    key: await encrypt(userKey.bytes(), await stretchMasterKey(masterKey)),
    kdf,
    publicKey: toBase64(pair.publicKey),
    encryptedPrivateKey: await encrypt(pair.privateKey, userKey),
  };
}

/** The user id in an access token's `sub` claim. */
export function tokenSubject(token: string): string {
  const payload = (token.split(".")[1] ?? "").replaceAll("-", "+").replaceAll("_", "/");
  const padded = payload.padEnd(Math.ceil(payload.length / 4) * 4, "=");
  const claims = JSON.parse(new TextDecoder().decode(fromBase64(padded))) as { sub?: unknown };
  if (typeof claims.sub !== "string") throw new Error("the vault token names no user");
  return claims.sub;
}

export class WrongPasswordError extends Error {
  constructor() {
    super("That master password is not right.");
    this.name = "WrongPasswordError";
  }
}

export interface UnlockOptions {
  deviceId: string;
  deviceName: string;
}

/** An unlocked vault for one person. Drop it to lock: the keys live only in this object. */
export class VaultSession {
  readonly api: VaultApi;
  readonly email: string;
  private readonly userKey: SymmetricKey;
  private readonly privateKey: Uint8Array;
  private orgKeys = new Map<string, SymmetricKey>();
  readonly userId: string;

  private constructor(api: VaultApi, email: string, userId: string, userKey: SymmetricKey, privateKey: Uint8Array) {
    this.api = api;
    this.email = email;
    this.userId = userId;
    this.userKey = userKey;
    this.privateKey = privateKey;
  }

  static async register(api: VaultApi, email: string, name: string, password: string): Promise<void> {
    await api.register(await makeRegistration(email, name, password, await api.prelogin(email)));
  }

  static async unlock(api: VaultApi, email: string, password: string, options: UnlockOptions): Promise<VaultSession> {
    const kdf = await api.prelogin(email);
    const masterKey = await deriveMasterKey(password, email, kdf);
    const hash = await masterPasswordHash(masterKey, password);
    let tokens;
    try {
      tokens = await api.login(normalizeEmail(email), hash, options.deviceId, options.deviceName);
    } catch (error) {
      if (error instanceof Error && "status" in error && error.status === 400) throw new WrongPasswordError();
      throw error;
    }
    const userKey = SymmetricKey.fromBytes(await decrypt(tokens.Key, await stretchMasterKey(masterKey)));
    const privateKey = await decrypt(tokens.PrivateKey, userKey);
    return new VaultSession(api, normalizeEmail(email), tokenSubject(tokens.access_token), userKey, privateKey);
  }

  lock(): void {
    this.api.logout();
    this.orgKeys.clear();
  }

  keyFor(organizationId: string | null): SymmetricKey {
    if (!organizationId) return this.userKey;
    const key = this.orgKeys.get(organizationId);
    if (!key) throw new Error("no key for this organization; sync first");
    return key;
  }

  async sync(): Promise<VaultData> {
    return this.load(await this.api.sync());
  }

  private async load(sync: SyncJson): Promise<VaultData> {
    const organizations: Organization[] = [];
    for (const org of sync.profile.organizations) {
      if (org.status !== MemberStatus.Confirmed || !org.key) continue;
      const key = SymmetricKey.fromBytes(await rsaDecrypt(org.key, this.privateKey));
      this.orgKeys.set(org.id, key);
      organizations.push({ id: org.id, name: org.name, key, type: org.type });
    }
    const collections = await Promise.all(
      sync.collections
        .filter((collection) => this.orgKeys.has(collection.organizationId))
        .map(async (collection) => ({
          id: collection.id,
          organizationId: collection.organizationId,
          name: await decryptText(collection.name, this.keyFor(collection.organizationId)),
        })),
    );
    const shown = sync.ciphers.filter(
      (cipher) =>
        !cipher.deletedDate &&
        (cipher.type === CipherType.Login || cipher.type === CipherType.SecureNote) &&
        (!cipher.organizationId || this.orgKeys.has(cipher.organizationId)),
    );
    const items = await Promise.all(shown.map((cipher) => decryptCipher(cipher, this.keyFor(cipher.organizationId))));
    items.sort((a, b) => a.name.localeCompare(b.name));
    return { items, organizations, collections, hidden: sync.ciphers.length - shown.length };
  }

  async save(item: Item): Promise<void> {
    const body = await encryptItem(item, this.keyFor(item.organizationId), this.userId);
    if (item.id) await this.api.updateCipher(item.id, { ...body, collectionIds: item.collectionIds });
    else if (item.organizationId) await this.api.createOrgCipher(body, item.collectionIds);
    else await this.api.createCipher(body);
  }

  async remove(item: Item): Promise<void> {
    if (item.id) await this.api.deleteCipher(item.id);
  }

  /** Moves a personal item into an organization: it is re-encrypted with the organization's key. */
  async share(item: Item, organizationId: string, collectionIds: string[]): Promise<void> {
    if (!item.id) throw new Error("save the item before sharing it");
    const moved = { ...item, organizationId, collectionIds };
    const body = await encryptItem(moved, this.keyFor(organizationId), this.userId);
    await this.api.shareCipher(item.id, { ...body, id: item.id }, collectionIds);
  }

  /** Creates the Shared organization owned by this person, with one collection. */
  async createSharedOrganization(collectionName = "General"): Promise<string> {
    const orgKey = SymmetricKey.generate();
    const own = await this.api.publicKey(this.userId);
    const pair = await generateKeyPair();
    const org = await this.api.createOrganization({
      name: SHARED_ORG,
      billingEmail: this.email,
      planType: 0,
      key: await rsaEncrypt(orgKey.bytes(), own),
      collectionName: await encryptText(collectionName, orgKey),
      keys: { publicKey: toBase64(pair.publicKey), encryptedPrivateKey: await encrypt(pair.privateKey, orgKey) },
    });
    return org.id;
  }

  async createCollection(organizationId: string, name: string): Promise<string> {
    return (await this.api.createCollection(organizationId, await encryptText(name, this.keyFor(organizationId)))).id;
  }

  /**
   * Brings `emails` into the organization: invites the ones not in it yet, then confirms every accepted member
   * by wrapping the organization key with that member's public key. Returns how many were confirmed.
   */
  async admit(organizationId: string, emails: string[], collectionIds: string[]): Promise<number> {
    const orgKey = this.keyFor(organizationId);
    const known = new Set((await this.api.members(organizationId)).map((member) => normalizeEmail(member.email)));
    const missing = emails.map(normalizeEmail).filter((email) => !known.has(email));
    if (missing.length > 0) await this.api.invite(organizationId, missing, collectionIds);
    let confirmed = 0;
    for (const member of await this.api.members(organizationId)) {
      if (member.status !== MemberStatus.Accepted || !member.userId) continue;
      const key = await rsaEncrypt(orgKey.bytes(), await this.api.publicKey(member.userId));
      await this.api.confirm(organizationId, member.id, key);
      confirmed += 1;
    }
    return confirmed;
  }
}

