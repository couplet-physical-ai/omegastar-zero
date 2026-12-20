//! The certificate used to sign completed documents.
//! It is self-signed during installation or supplied by an admin. Both forms use PKCS#12 module secrets.
//!
//! Rust uses rcgen for certificates, p12-keystore for PKCS#12 and x509-parser for reading.
//! Here, `@peculiar/x509` handles certificates and `pkijs` handles PKCS#12.
//!
//! The certificate uses ECDSA P-256 with SHA-256. Its subject and issuer are `CN=<name>, O=<name>`.
//! It is valid from midnight UTC on the current date to midnight ten years later, capped at day 28.
//! It has critical digitalSignature and contentCommitment key usage. Its serial is the SHA-256 hash of the public key.
//!
//! PKCS#12 uses PBES2 with PBKDF2-HMAC-SHA256, 10000 rounds and AES-256-CBC for the certificate safe and shrouded key.
//! Its HMAC-SHA256 MAC uses 10000 rounds of the PKCS#12 KDF.
//! The local key id is the certificate's SHA-256 in hex. The key's friendly name is `signing`.

// @peculiar/x509 needs the Reflect metadata polyfill loaded once, before it; this file is Sign's entry to it.
import "reflect-metadata";

import { createHash, randomBytes } from "node:crypto";

import * as x509 from "@peculiar/x509";
import * as asn1js from "asn1js";
import * as pkijs from "pkijs";
import { Temporal } from "temporal-polyfill";

import { decodeBase64, OmzError } from "../../core/index.ts";
import type { AppState } from "../../core/index.ts";
import { putSecret, secret } from "../services/index.ts";
import { ID } from "./perms.ts";

const P12 = "CERT_P12";
const PASSPHRASE = "CERT_PASSPHRASE";
const SOURCE = "CERT_SOURCE";
const SELF_SIGNED = "self_signed";
const CUSTOM = "custom";
/** How long a self-signed certificate lasts, in years. */
const YEARS = 10;

/** What the engine signs with. */
export interface Signing {
  p12_base64: string;
  passphrase: string;
}

/** The certificate as admins see it. */
export interface Certificate {
  /** `self_signed` or `custom`. */
  source: string;
  subject: string;
  issuer: string;
  not_after: string;
  /** SHA-256 of the certificate, hex. */
  sha256: string;
}

function failed(what: string, error: unknown): OmzError {
  return OmzError.domain(
    500,
    "sign_certificate",
    `cannot ${what}: ${errorText(error)}`,
    "sign.admin_certificate_reset makes a new self-signed certificate.",
  );
}

function unusable(message: string): OmzError {
  return OmzError.domain(
    422,
    "sign_invalid",
    message,
    "Give a PKCS#12 (.p12 or .pfx) file holding the private key and its certificate, and its passphrase.",
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function newPassphrase(): string {
  return randomBytes(24).toString("hex");
}

const P256 = { name: "ECDSA", namedCurve: "P-256" };

/** A new self-signed signing certificate for `name`, as PKCS#12 sealed with `passphrase`. */
export async function selfSigned(name: string, passphrase: string, now: Date): Promise<Uint8Array> {
  let keys: CryptoKeyPair;
  try {
    keys = await crypto.subtle.generateKey(P256, true, ["sign", "verify"]);
  } catch (error) {
    throw failed("make a signing key", error);
  }
  let cert: x509.X509Certificate;
  try {
    cert = await signingCertificate(name, keys, now);
  } catch (error) {
    throw failed("sign the certificate", error);
  }
  let pkcs8: Uint8Array;
  try {
    pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keys.privateKey));
  } catch (error) {
    throw failed("keep the key", error);
  }
  try {
    return await writePkcs12(cert, pkcs8, "signing", passphrase);
  } catch (error) {
    throw failed("write the certificate", error);
  }
}

/** The certificate rcgen made for `name` and `keys` on the day of `now` (its to-be-signed bytes are rcgen's). */
export async function signingCertificate(name: string, keys: CryptoKeyPair, now: Date): Promise<x509.X509Certificate> {
  // Glue (rcgen's serial): the first 20 bytes of the SHA-256 of the raw public key, made positive.
  const serial = sha256(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey))).subarray(0, 20);
  serial[0] = (serial[0] ?? 0) & 0x7f;
  const [year, month, day] = [now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()];
  // rcgen writes the attribute values as UTF8String.
  const dn = new x509.Name([{ CN: [{ utf8String: name }] }, { O: [{ utf8String: name }] }]);
  const usage = x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.nonRepudiation;
  return x509.X509CertificateGenerator.createSelfSigned(
    {
      serialNumber: hex(serial),
      name: dn,
      notBefore: new Date(Date.UTC(year, month, day)),
      notAfter: new Date(Date.UTC(year + YEARS, month, Math.min(day, 28))),
      signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
      keys,
      extensions: [new x509.KeyUsagesExtension(usage, true)],
    },
    crypto,
  );
}

/** The leaf certificate of `p12`, checking that it opens with `passphrase` and holds a private key. */
export async function leaf(p12: Uint8Array, passphrase: string): Promise<Uint8Array> {
  let chains: KeyChain[];
  try {
    chains = await openPkcs12(p12, passphrase);
  } catch (error) {
    throw unusable(`the certificate does not open: ${errorText(error)}`);
  }
  const first = chains[0];
  if (first === undefined) {
    throw unusable("the file holds no private key");
  }
  if (first.cert === null) {
    throw unusable("the file holds no certificate for its key");
  }
  return first.cert;
}

/** How a certificate reads to an admin. */
export function describe(source: string, der: Uint8Array): Certificate {
  let cert: x509.X509Certificate;
  try {
    cert = new x509.X509Certificate(firstElement(der));
  } catch (error) {
    throw unusable(`the certificate does not parse: ${errorText(error)}`);
  }
  return {
    source,
    subject: nameText(cert.subjectName.toArrayBuffer()),
    issuer: nameText(cert.issuerName.toArrayBuffer()),
    not_after: rfc3339(cert.notAfter),
    sha256: hex(sha256(der)),
  };
}

/** The kept signing certificate, made the first time. */
export async function ensure(app: AppState): Promise<Signing> {
  const stored = await secret(app, ID, P12);
  const pass = await secret(app, ID, PASSPHRASE);
  if (stored !== null && pass !== null && stored !== "") {
    return { p12_base64: stored, passphrase: pass };
  }
  return reset(app);
}

/** Replaces the certificate with a new self-signed one. */
export async function reset(app: AppState): Promise<Signing> {
  const pass = newPassphrase();
  const p12 = await selfSigned("Omegastar Zero Sign", pass, new Date());
  return keep(app, p12, pass, SELF_SIGNED);
}

/** Replaces the certificate with an admin's, after checking it opens and holds a key. */
export async function replace(app: AppState, p12Base64: string, passphrase: string): Promise<Certificate> {
  let p12: Uint8Array;
  try {
    p12 = decodeBase64(p12Base64.trim());
  } catch (error) {
    throw unusable(`p12_base64 is not base64: ${errorText(error)}`);
  }
  const der = await leaf(p12, passphrase);
  const described = describe(CUSTOM, der);
  await keep(app, p12, passphrase, CUSTOM);
  return described;
}

async function keep(app: AppState, p12: Uint8Array, passphrase: string, source: string): Promise<Signing> {
  const encoded = Buffer.from(p12).toString("base64");
  await putSecret(app, ID, P12, encoded);
  await putSecret(app, ID, PASSPHRASE, passphrase);
  await putSecret(app, ID, SOURCE, source);
  return { p12_base64: encoded, passphrase };
}

/** The kept certificate as admins see it; `null` before install. */
export async function current(app: AppState): Promise<Certificate | null> {
  const p12 = await secret(app, ID, P12);
  const pass = await secret(app, ID, PASSPHRASE);
  if (p12 === null || pass === null) {
    return null;
  }
  const source = (await secret(app, ID, SOURCE)) ?? SELF_SIGNED;
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(p12);
  } catch (error) {
    throw failed("read the kept certificate", error);
  }
  const der = await leaf(bytes, pass);
  return describe(source, der);
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function sha256(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(bytes).digest());
}

function utf8(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).slice().buffer;
}

// Glue: what x509-parser showed that the libraries do not.

/** Glue (x509-parser reads one certificate and ignores the bytes after it): the first DER element of `der`. */
function firstElement(der: Uint8Array): Uint8Array {
  const { offset } = asn1js.fromBER(der);
  return offset > 0 ? der.slice(0, offset) : der;
}

/** x509-parser's abbreviations, then the short names of its OID registry, for name attributes. */
const NAME_ABBREVIATIONS: Record<string, string> = {
  "2.5.4.3": "CN",
  "2.5.4.6": "C",
  "2.5.4.7": "L",
  "2.5.4.8": "ST",
  "2.5.4.10": "O",
  "2.5.4.11": "OU",
  "0.9.2342.19200300.100.1.25": "DC",
  "1.2.840.113549.1.9.1": "Email",
  "0.9.2342.19200300.100.1.1": "uid",
  "1.2.840.113549.1.9.2": "unstructuredName",
  "1.2.840.113549.1.9.3": "contentType",
  "1.2.840.113549.1.9.4": "id-messageDigest",
  "1.2.840.113549.1.9.5": "signing-time",
  "1.2.840.113549.1.9.7": "challengePassword",
  "1.2.840.113549.1.9.14": "extensionRequest",
  "1.2.840.113549.1.9.15": "smimeCapabilities",
  "1.2.840.113549.1.9.20": "friendlyName",
  "1.3.6.1.4.1.311.60.2.1.1": "msJurisdictionLocality",
  "1.3.6.1.4.1.311.60.2.1.2": "msJurisdictionStateOrProvince",
  "1.3.6.1.4.1.311.60.2.1.3": "msJurisdictionCountry",
  "2.5.4.0": "objectClass",
  "2.5.4.1": "aliasedEntryName",
  "2.5.4.2": "knowledgeInformation",
  "2.5.4.4": "surname",
  "2.5.4.5": "serialNumber",
  "2.5.4.9": "streetAddress",
  "2.5.4.12": "title",
  "2.5.4.13": "description",
  "2.5.4.14": "searchGuide",
  "2.5.4.15": "businessCategory",
  "2.5.4.16": "postalAddress",
  "2.5.4.17": "postalCode",
  "2.5.4.41": "name",
  "2.5.4.42": "givenName",
  "2.5.4.43": "initials",
  "2.5.4.44": "generationQualifier",
  "2.5.4.45": "uniqueIdentifier",
  "2.5.4.46": "dnQualifier",
};
/** Universal string tags x509-parser shows as UTF-8 text. */
const TEXT_TAGS = new Set([18, 26, 19, 27, 7, 25, 20, 21, 12, 22]);
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const strictUtf16 = new TextDecoder("utf-16be", { fatal: true, ignoreBOM: true });

/** Glue (x509-parser's `X509Name` display): `CN=a + OU=b, O=c`, string values as text, others as upper hex. */
function nameText(name: ArrayBuffer): string {
  try {
    const rdns = (asn1js.fromBER(name).result as asn1js.Sequence).valueBlock.value as asn1js.Set[];
    return rdns
      .map((rdn) =>
        (rdn.valueBlock.value as asn1js.Sequence[])
          .map((atv) => {
            const [type, value] = atv.valueBlock.value as [asn1js.ObjectIdentifier, asn1js.BaseBlock];
            const id = type.valueBlock.toString();
            const bytes = value.valueBeforeDecodeView.subarray(value.idBlock.blockLength + value.lenBlock.blockLength);
            const tag = value.idBlock.tagClass === 1 ? value.idBlock.tagNumber : -1;
            let text = Buffer.from(bytes).toString("hex").toUpperCase();
            if (TEXT_TAGS.has(tag)) {
              text = strictUtf8.decode(bytes);
            } else if (tag === 30) {
              text = strictUtf16.decode(bytes);
            }
            return `${NAME_ABBREVIATIONS[id] ?? `OID(${id})`}=${text}`;
          })
          .join(" + "),
      )
      .join(", ");
  } catch {
    return "<X509Error: Invalid X.509 name>";
  }
}

/** Glue (chrono's `to_rfc3339` of x509-parser's whole-second time): `2036-12-16T00:00:00+00:00`. */
function rfc3339(at: Date): string {
  return Number.isNaN(at.getTime())
    ? ""
    : Temporal.Instant.fromEpochMilliseconds(at.getTime()).toString({ timeZone: "UTC", smallestUnit: "second" });
}

// PKCS#12 on pkijs, read and written as p12-keystore 0.4.3 did.

const OID_CERT_BAG = "1.2.840.113549.1.12.10.1.3";
const OID_KEY_BAG = "1.2.840.113549.1.12.10.1.1";
const OID_SHROUDED_KEY_BAG = "1.2.840.113549.1.12.10.1.2";
const OID_FRIENDLY_NAME = "1.2.840.113549.1.9.20";
const OID_LOCAL_KEY_ID = "1.2.840.113549.1.9.21";
const OID_CERT_X509 = "1.2.840.113549.1.9.22.1";
const OID_DATA = "1.2.840.113549.1.7.1";
/** p12-keystore's writer defaults (taken from the JVM). */
const WRITE_ITERATIONS = 10000;
/** p12-keystore's refusal of costlier MAC and PBKDF2 rounds, so an upload cannot hold the server up. */
const MAX_ITERATIONS = 1_000_000;

/**
 * Glue for pkcs5 0.8's PBES2 as p12-keystore wrote and read it.
 * pkijs uses a 64-byte PBKDF2 salt, but p12-keystore accepts only 32 bytes.
 * Keep the encrypted content in one primitive OCTET STRING.
 * p12-keystore needs DER. pkijs splits the content into 1024-byte BER chunks.
 * Reject PBKDF2 counts above one million.
 */
class Pkcs12Engine extends pkijs.CryptoEngine {
  constructor() {
    super({ name: "sign", crypto });
  }

  override async encryptEncryptedContentInfo(p: pkijs.CryptoEngineEncryptParams): Promise<pkijs.EncryptedContentInfo> {
    const salt = this.getRandomValues(new Uint8Array(32));
    const iv = this.getRandomValues(new Uint8Array(16));
    const prf = this.getOIDByAlgorithm({ name: "HMAC", hash: { name: p.hmacHashAlgorithm } } as { name: string }, true);
    const base = await this.importKey("raw", p.password, "PBKDF2", false, ["deriveKey"]);
    const pbkdf2 = { name: "PBKDF2", hash: p.hmacHashAlgorithm, salt, iterations: p.iterationCount };
    const key = await this.deriveKey(pbkdf2, base, p.contentEncryptionAlgorithm, false, ["encrypt"]);
    const data = await this.encrypt({ name: p.contentEncryptionAlgorithm.name, iv }, key, p.contentToEncrypt);
    const kdf = new pkijs.PBKDF2Params({
      salt: new asn1js.OctetString({ valueHex: salt }),
      iterationCount: p.iterationCount,
      prf: new pkijs.AlgorithmIdentifier({ algorithmId: prf, algorithmParams: new asn1js.Null() }),
    });
    const cipher = this.getOIDByAlgorithm(p.contentEncryptionAlgorithm, true);
    const pbes2 = new pkijs.PBES2Params({
      keyDerivationFunc: new pkijs.AlgorithmIdentifier({ algorithmId: "1.2.840.113549.1.5.12", algorithmParams: kdf.toSchema() }),
      encryptionScheme: new pkijs.AlgorithmIdentifier({ algorithmId: cipher, algorithmParams: new asn1js.OctetString({ valueHex: iv }) }),
    });
    return new pkijs.EncryptedContentInfo({
      contentType: p.contentType,
      contentEncryptionAlgorithm: new pkijs.AlgorithmIdentifier({ algorithmId: "1.2.840.113549.1.5.13", algorithmParams: pbes2.toSchema() }),
      encryptedContent: new asn1js.OctetString({ valueHex: data }),
      disableSplit: true,
    });
  }

  override deriveKey(...args: Parameters<pkijs.CryptoEngine["deriveKey"]>): Promise<CryptoKey> {
    if (((args[0] as { iterations?: number }).iterations ?? 0) > MAX_ITERATIONS) {
      throw new Error("Invalid parameters: more than a million PBKDF2 rounds");
    }
    return super.deriveKey(...args);
  }
}

// pkijs' engine type predates SubtleCrypto's encapsulate/decapsulate methods; pkijs never calls them.
const engine = new Pkcs12Engine() as unknown as pkijs.ICryptoEngine;

/** A private key of a PKCS#12 file, with its alias and the certificate that has its local key id. */
export interface KeyChain {
  alias: string;
  /** PKCS#8 DER. */
  key: Uint8Array;
  /** The leaf certificate's DER, as stored in its bag. */
  cert: Uint8Array | null;
}

/** One value of a bag attribute, or `undefined`. */
function bagAttribute(bag: pkijs.SafeBag, type: string): asn1js.BaseBlock | undefined {
  return bag.bagAttributes?.find((attribute) => attribute.type === type)?.values[0];
}

/**
 * `KeyStore::from_pkcs12(.., Pkcs12ImportPolicy::Relaxed)` keeps only private key chains.
 * It orders chains by alias as UTF-8 strings, like a `BTreeMap`.
 * The first chain is `private_key_chain()`.
 */
export async function openPkcs12(p12: Uint8Array, passphrase: string): Promise<KeyChain[]> {
  const password = utf8(passphrase);
  const pfx = pkijs.PFX.fromBER(p12.slice().buffer);
  // Glue (p12-keystore's refusals): PFX v3, password integrity only, a MAC only when the file has one, its cost.
  if (pfx.version !== 3) {
    throw new Error("Invalid PFX version");
  }
  if (pfx.authSafe.contentType !== OID_DATA) {
    throw new Error("Unsupported ContentType");
  }
  if ((pfx.macData?.iterations ?? 0) > MAX_ITERATIONS) {
    throw new Error("Invalid parameters: more than a million MAC rounds");
  }
  await pfx.parseInternalValues({ password, checkIntegrity: pfx.macData !== undefined }, engine);
  const safe = pfx.parsedValue?.authenticatedSafe as pkijs.AuthenticatedSafe;
  await safe.parseInternalValues({ safeContents: safe.safeContents.map(() => ({ password })) }, engine);
  // Glue (p12-keystore's bag reading): keys, certificates, their local key ids and BMPString friendly names.
  const keys: { name: string | null; id: string | null; key: Uint8Array }[] = [];
  const certs: { id: string | null; der: Uint8Array; subject: string }[] = [];
  for (const { value } of safe.parsedValue?.safeContents ?? []) {
    for (const bag of (value as pkijs.SafeContents).safeBags) {
      const friendly = bagAttribute(bag, OID_FRIENDLY_NAME);
      const name = friendly instanceof asn1js.BmpString ? friendly.valueBlock.value : null;
      const local = bagAttribute(bag, OID_LOCAL_KEY_ID);
      const id = local instanceof asn1js.OctetString ? hex(local.valueBlock.valueHexView) : null;
      if (bag.bagId === OID_SHROUDED_KEY_BAG) {
        const { encryptionAlgorithm, encryptedData } = bag.bagValue as pkijs.PKCS8ShroudedKeyBag;
        const encryptedContentInfo = new pkijs.EncryptedContentInfo({ contentEncryptionAlgorithm: encryptionAlgorithm, encryptedContent: encryptedData });
        const plain = await new pkijs.EncryptedData({ encryptedContentInfo }).decrypt({ password }, engine);
        pkijs.PrivateKeyInfo.fromBER(plain);
        keys.push({ name, id, key: new Uint8Array(plain) });
      } else if (bag.bagId === OID_KEY_BAG) {
        keys.push({ name, id, key: new Uint8Array((bag.bagValue as pkijs.PrivateKeyInfo).toSchema().toBER()) });
      } else if (bag.bagId === OID_CERT_BAG) {
        const certBag = bag.bagValue as pkijs.CertBag;
        if (certBag.certId !== OID_CERT_X509 || !(certBag.parsedValue instanceof pkijs.Certificate)) {
          throw new Error("Unsupported certificate type");
        }
        const der = new Uint8Array((certBag.certValue as asn1js.OctetString).valueBlock.valueHexView);
        certs.push({ id, der, subject: nameText(certBag.parsedValue.subject.valueBeforeDecode) });
      }
    }
  }
  // Glue for p12-keystore's key chains. A key needs a local key id, and its certificate must have the same id.
  // Use the key's friendly name as the alias. Fall back to the certificate subject, then the id in hex.
  const chains: KeyChain[] = [];
  for (const { name, id, key } of keys) {
    if (id !== null) {
      const match = certs.find((cert) => cert.id === id);
      chains.push({ alias: name ?? match?.subject ?? id, key, cert: match?.der ?? null });
    }
  }
  return chains.toSorted((a, b) => Buffer.compare(Buffer.from(a.alias), Buffer.from(b.alias)));
}

/** `KeyStore::writer(passphrase).write()` for one private key chain of a single certificate. */
export async function writePkcs12(
  cert: x509.X509Certificate,
  pkcs8: Uint8Array,
  alias: string,
  passphrase: string,
): Promise<Uint8Array> {
  const der = new Uint8Array(cert.rawData);
  const password = utf8(passphrase);
  const localKeyId = new pkijs.Attribute({
    type: OID_LOCAL_KEY_ID,
    values: [new asn1js.OctetString({ valueHex: utf8(hex(sha256(der))) })],
  });
  // The certificate bag: its subject as friendly name (left out when it does not fit a BMPString) and the key id.
  const subject = nameText(cert.subjectName.toArrayBuffer());
  const certAttributes = /[\u{10000}-\u{10FFFF}]/u.test(subject) ? [localKeyId] : [localKeyId, friendlyName(subject)];
  const certBag = new pkijs.SafeBag({
    bagId: OID_CERT_BAG,
    bagValue: new pkijs.CertBag({ certId: OID_CERT_X509, certValue: new asn1js.OctetString({ valueHex: der }) }),
    bagAttributes: derSetOrder(certAttributes),
  });
  // The key bag: shrouded with the same scheme, the alias as friendly name.
  const encryption = {
    password,
    contentEncryptionAlgorithm: { name: "AES-CBC", length: 256 },
    hmacHashAlgorithm: "SHA-256",
    iterationCount: WRITE_ITERATIONS,
  };
  const shrouded = new pkijs.PKCS8ShroudedKeyBag({ parsedValue: pkijs.PrivateKeyInfo.fromBER(pkcs8.slice().buffer) });
  await shrouded.makeInternalValues(encryption, engine);
  const keyBag = new pkijs.SafeBag({
    bagId: OID_SHROUDED_KEY_BAG,
    bagValue: shrouded,
    bagAttributes: derSetOrder([friendlyName(alias), localKeyId]),
  });
  // The certificates in an encrypted safe, the key in a plain one, and the MAC over both.
  const authenticatedSafe = new pkijs.AuthenticatedSafe({
    parsedValue: {
      safeContents: [
        { privacyMode: 1, value: new pkijs.SafeContents({ safeBags: [certBag] }) },
        { privacyMode: 0, value: new pkijs.SafeContents({ safeBags: [keyBag] }) },
      ],
    },
  });
  await authenticatedSafe.makeInternalValues({ safeContents: [encryption, {}] }, engine);
  const pfx = new pkijs.PFX({ parsedValue: { integrityMode: 0, authenticatedSafe } });
  await pfx.makeInternalValues(
    { password, iterations: WRITE_ITERATIONS, pbkdf2HashAlgorithm: "SHA-256", hmacHashAlgorithm: "SHA-256" },
    engine,
  );
  return new Uint8Array(pfx.toSchema().toBER());
}

function friendlyName(text: string): pkijs.Attribute {
  return new pkijs.Attribute({ type: OID_FRIENDLY_NAME, values: [new asn1js.BmpString({ value: text })] });
}

/** Glue (DER `SET OF`, which pkijs leaves in insertion order): the attributes sorted by their encodings. */
function derSetOrder(attributes: pkijs.Attribute[]): pkijs.Attribute[] {
  return attributes.toSorted((a, b) => Buffer.compare(Buffer.from(a.toSchema().toBER()), Buffer.from(b.toSchema().toBER())));
}
