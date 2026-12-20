//! Certificates through `@peculiar/x509` and `node:crypto`: PEM and certificates as the server reads them,
//! and the certificates it makes in the layouts `rcgen` gave them: the self-signed pinned pair (rcgen 0.14's
//! `generate_simple_self_signed`) and the TLS-ALPN-01 challenge certificate (rcgen 0.13, under rustls-acme).
//! The library's generators sign through WebCrypto, so everything that makes a certificate is async and named
//! `create…`. `@peculiar/x509` needs `reflect-metadata` loaded first, hence the import at the top.

import "reflect-metadata";

import crypto from "node:crypto";

import * as x509 from "@peculiar/x509";
import * as asn1js from "asn1js";
import ipaddr from "ipaddr.js";

import { parseIpAddr } from "../../core/index.ts";

type Bytes = Uint8Array;

/// A certificate chain and its private key, as the TLS stack takes them.
export interface KeyPair {
  /// PEM certificate chain, leaf first.
  cert: string;
  /// PEM PKCS#8 private key.
  key: string;
}

/// A certificate the server will not make, such as one for a name that is neither an address nor ASCII.
export class RcgenError extends Error {
  override name = "RcgenError";
}

/// PEM that does not decode. The message is the library's.
export class PemError extends Error {
  override name = "PemError";
}

// PEM

/// One PEM block.
export interface Pem {
  tag: string;
  contents: Bytes;
}

/// Reads PEM blocks from `text` with `PemConverter`. Skips blocks with an invalid symbol or mismatched label.
/// Accepts CR or CRLF line endings, whitespace around lines, blank lines, and base64 without padding.
/// Throws `PemError` when a block does not decode.
export function pemBlocks(text: string): Pem[] {
  const lines = text
    .split(/\r\n?|\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const padded = lines
    .join("\n")
    .replace(/^([A-Za-z0-9+/]+)(\n-----END )/gm, (_, last: string, end: string) => `${last}${"=".repeat((4 - (last.length % 4)) % 4)}${end}`);
  let blocks: x509.PemStruct[];
  try {
    blocks = x509.PemConverter.decodeWithHeaders(padded);
  } catch (error) {
    throw new PemError(error instanceof Error ? error.message : String(error), { cause: error });
  }
  return blocks.map((block) => ({ tag: block.type, contents: new Uint8Array(block.rawData) }));
}

/// A DER certificate as one PEM block: 64-column base64, LF line ends, a final LF.
export function certificatePem(der: Bytes): string {
  return `${x509.PemConverter.encode(der, "CERTIFICATE")}\n`;
}

// Reading certificates

/// The OIDs of `subjectAltName` and `commonName`.
const OID_SUBJECT_ALT_NAME = "2.5.29.17";
const OID_CN = "2.5.4.3";

/// A subject alternative name the server uses: a DNS name, or an address in the library's text.
export interface AltName {
  kind: "dns" | "ip";
  value: string;
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

/// A string the library decoded one byte per character, read again as UTF-8 (x509-parser's `as_str`); none
/// when the bytes are not UTF-8.
function utf8Again(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  try {
    return strictUtf8.decode(Buffer.from(text, "latin1"));
  } catch {
    return undefined;
  }
}

/// A certificate parsed by `@peculiar/x509`.
/// Exposes the version, extension OIDs and criticality, subject alternative names, and common names as x509-parser
/// reads them. Extension values are not parsed.
/// The constructor throws the library's error when `der` is not a single certificate.
export class Certificate extends x509.X509Certificate {
  /// Reads the first certificate in `der`, ignoring trailing bytes as x509-parser did.
  /// The constructor and webpki reject trailing bytes.
  static first(der: Bytes): Certificate {
    const end = asn1js.fromBER(der).offset;
    return new Certificate(end > 0 ? der.slice(0, end) : der);
  }

  /// The `version` field: 0 for v1, 2 for v3.
  get version(): number {
    return this.asn.tbsCertificate.version;
  }

  /// Each extension's OID and criticality, in order.
  get extensionFlags(): { oid: string; critical: boolean }[] {
    return (this.asn.tbsCertificate.extensions ?? []).map((extension) => ({ oid: extension.extnID, critical: extension.critical }));
  }

  /// The DNS names and addresses among the subject alternative names. None, as with x509-parser, unless there
  /// is exactly one such extension and it parses; DNS names that are not UTF-8 are left out.
  altNames(): AltName[] | undefined {
    const found = (this.asn.tbsCertificate.extensions ?? []).filter((extension) => extension.extnID === OID_SUBJECT_ALT_NAME);
    const [only] = found;
    if (only === undefined || found.length > 1) return undefined;
    let san: x509.SubjectAlternativeNameExtension;
    try {
      san = new x509.SubjectAlternativeNameExtension(new x509.Extension(only.extnID, only.critical, only.extnValue.buffer).rawData);
    } catch {
      return undefined;
    }
    return san.names.items.flatMap((name): AltName[] => {
      if (name.type === "ip") return [{ kind: "ip", value: name.value }];
      if (name.type !== "dns") return [];
      const text = utf8Again(name.value);
      return text === undefined ? [] : [{ kind: "dns", value: text }];
    });
  }

  /// The common names of the subject or the issuer that read as text: UTF8String, PrintableString and IA5String
  /// values (x509-parser's `as_str`), in order.
  commonNames(of: "subject" | "issuer"): string[] {
    const names: string[] = [];
    for (const rdn of this.asn.tbsCertificate[of]) {
      for (const attribute of rdn) {
        if (attribute.type !== OID_CN) continue;
        const value = attribute.value;
        const text = value.utf8String ?? utf8Again(value.printableString ?? value.ia5String);
        if (text !== undefined) names.push(text);
      }
    }
    return names;
  }
}

// Keys

export type Curve = "P-256" | "P-384";

const CURVE_OF: Readonly<Record<string, Curve>> = { prime256v1: "P-256", secp384r1: "P-384" };
const HASH: Readonly<Record<Curve, string>> = { "P-256": "SHA-256", "P-384": "SHA-384" };

/// An ECDSA key pair on P-256 or P-384, the keys rcgen made.
export class EcKey {
  private constructor(
    readonly curve: Curve,
    readonly privateKey: crypto.KeyObject,
  ) {}

  /// A new random key.
  static generate(curve: Curve): EcKey {
    return new EcKey(curve, crypto.generateKeyPairSync("ec", { namedCurve: curve }).privateKey);
  }

  /// `privateKey` as an `EcKey`. Throws `RcgenError` for any other kind of key.
  static from(privateKey: crypto.KeyObject): EcKey {
    const curve = CURVE_OF[privateKey.asymmetricKeyDetails?.namedCurve ?? ""];
    if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ec" || curve === undefined) {
      throw new RcgenError("only ECDSA P-256 and P-384 private keys make certificates");
    }
    return new EcKey(curve, privateKey);
  }

  /// The uncompressed public point.
  get publicRaw(): Bytes {
    const jwk = this.privateKey.export({ format: "jwk" });
    return Uint8Array.from([4, ...Buffer.from(jwk.x ?? "", "base64url"), ...Buffer.from(jwk.y ?? "", "base64url")]);
  }

  /// `SubjectPublicKeyInfo` DER.
  spki(): Bytes {
    return new Uint8Array(crypto.createPublicKey(this.privateKey).export({ format: "der", type: "spki" }));
  }

  /// The PKCS#8 key as a `PRIVATE KEY` PEM block.
  pem(): string {
    return String(this.privateKey.export({ format: "pem", type: "pkcs8" }));
  }
}

// Making certificates

/// A subject alternative name: a DNS name, or an address in Rust's `IpAddr` text.
export type SanType = { dns: string } | { ip: string };

/// An X.509v3 extension with DER content, as rcgen's `CustomExtension`.
export interface CustomExtension {
  oid: number[];
  critical: boolean;
  content: Bytes;
}

/// What rcgen's `CertificateParams` held for the certificates this server makes.
export interface CertificateParams {
  /// Milliseconds since the epoch, whole seconds.
  notBefore: number;
  notAfter: number;
  subjectAltNames: SanType[];
  /// (attribute OID, UTF8String value) pairs, one relative name each, in order.
  distinguishedName: [number[], string][];
  customExtensions: CustomExtension[];
}

/// Which rcgen wrote the certificate: 0.14 marks the SAN extension critical when the subject is empty, 0.13
/// never did.
export type RcgenVersion = "0.13" | "0.14";

const OID_COMMON_NAME = [2, 5, 4, 3];
/// `id-pe-acmeIdentifier` (RFC 8737).
const OID_PE_ACME = [1, 3, 6, 1, 5, 5, 7, 1, 31];

/// `CertificateParams::new(names)`: an address becomes an IP SAN, anything else a DNS SAN (which must be
/// ASCII); validity from 1975-01-01 to 4096-01-01; subject CN "rcgen self signed cert".
/// Throws `RcgenError` for a name that is neither.
export function certificateParams(names: readonly string[]): CertificateParams {
  const subjectAltNames = names.map((name): SanType => {
    const ip = parseIpAddr(name);
    if (ip !== null) return { ip };
    if (!/^\p{ASCII}*$/u.test(name)) throw new RcgenError(`not an address or an ASCII DNS name: ${name}`);
    return { dns: name };
  });
  return {
    notBefore: Date.UTC(1975, 0, 1),
    notAfter: Date.UTC(4096, 0, 1),
    subjectAltNames,
    distinguishedName: [[OID_COMMON_NAME, "rcgen self signed cert"]],
    customExtensions: [],
  };
}

/// `CustomExtension::new_acme_identifier`: the critical acmeIdentifier extension holding `sha256Digest`.
export function acmeIdentifier(sha256Digest: Bytes): CustomExtension {
  if (sha256Digest.length !== 32) throw new RcgenError("the acmeIdentifier digest must be 32 bytes");
  return { oid: OID_PE_ACME, critical: true, content: new Uint8Array(new asn1js.OctetString({ valueHex: sha256Digest }).toBER()) };
}

/// A name with one UTF8String attribute per relative name, as rcgen wrote it.
function nameOf(dn: readonly [number[], string][]): x509.Name {
  return new x509.Name(dn.map(([oid, value]) => ({ [oid.join(".")]: [{ utf8String: value }] })));
}

/// Emits extensions in rcgen's order: subject alternative names, then custom extensions.
/// Addresses use the library's full hexadecimal form.
/// The library reads the dotted part of `::ffff:1.2.3.4` as hexadecimal groups.
function extensions(params: CertificateParams, version: RcgenVersion): x509.Extension[] {
  const out: x509.Extension[] = [];
  if (params.subjectAltNames.length > 0) {
    const names = params.subjectAltNames.map((san) =>
      "dns" in san ? { type: "dns" as const, value: san.dns } : { type: "ip" as const, value: ipaddr.parse(san.ip).toNormalizedString() },
    );
    out.push(new x509.SubjectAlternativeNameExtension(names, version === "0.14" && params.distinguishedName.length === 0));
  }
  for (const extension of params.customExtensions) out.push(new x509.Extension(extension.oid.join("."), extension.critical, extension.content));
  return out;
}

/// `CertificateParams::self_signed`: a DER certificate for `key`, signed by it with ECDSA and the curve's hash.
/// The serial is rcgen's: SHA-256 of the raw public key, first 20 bytes, top bit cleared. The library writes
/// UTCTime up to 2049 and GeneralizedTime after, as rcgen did.
export async function createSelfSigned(params: CertificateParams, key: EcKey, version: RcgenVersion): Promise<Bytes> {
  const serial = new Uint8Array(crypto.createHash("sha256").update(key.publicRaw).digest()).subarray(0, 20);
  serial[0] = (serial[0] ?? 0) & 0x7f;
  const name = nameOf(params.distinguishedName);
  const cert = await x509.X509CertificateGenerator.create(
    {
      serialNumber: Buffer.from(serial).toString("hex"),
      issuer: name,
      subject: name,
      notBefore: new Date(params.notBefore),
      notAfter: new Date(params.notAfter),
      publicKey: key.spki(),
      signingKey: key.privateKey.toCryptoKey({ name: "ECDSA", namedCurve: key.curve }, false, ["sign"]),
      signingAlgorithm: { name: "ECDSA", hash: HASH[key.curve] },
      extensions: extensions(params, version),
    },
    crypto.webcrypto as Crypto,
  );
  return new Uint8Array(cert.rawData);
}

/// Matches rcgen 0.14's `generate_simple_self_signed(names)`.
/// Creates a self-signed certificate for `names` with a new ECDSA P-384 key.
/// The certificate is valid from 1975 to 4096 and has CN `rcgen self signed cert`.
/// Throws `RcgenError` when a name is neither an address nor ASCII.
export async function createSimpleSelfSigned(names: readonly string[]): Promise<KeyPair> {
  const params = certificateParams(names);
  const key = EcKey.generate("P-384");
  return { cert: certificatePem(await createSelfSigned(params, key, "0.14")), key: key.pem() };
}

/// Matches the TLS-ALPN-01 challenge certificate from rustls-acme's `Account::tls_alpn_01`.
/// Uses rcgen 0.13 parameters for `domain` and a new P-256 key.
/// The critical acmeIdentifier extension contains `keyAuthorizationSha256`.
export async function createTlsAlpn01Certificate(domain: string, keyAuthorizationSha256: Uint8Array): Promise<KeyPair> {
  const params = certificateParams([domain]);
  params.customExtensions = [acmeIdentifier(keyAuthorizationSha256)];
  const key = EcKey.generate("P-256");
  return { cert: certificatePem(await createSelfSigned(params, key, "0.13")), key: key.pem() };
}
