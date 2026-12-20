//! rustls-webpki rejects certificate chains accepted by the TLS library. Version 0.2.5 used rustls with ring,
//! selected by `omz_core::crypto::crypto_provider`. BoringSSL accepts SHA-1 signatures, RSA keys under 2048 bits,
//! other curves, and public keys distrusted by webpki.
//!
//! The v0.2.5 lock lists rustls 0.23.48 with ring, std, logging, and tls12; rustls-webpki 0.103.17; ring 0.17.14;
//! rustls-pki-types 1.16.0; rustls-platform-verifier 0.7.1; and reqwest 0.13.5.
//! reqwest uses `rustls-no-provider`, so its default verifier is `rustls_platform_verifier::Verifier` on the installed
//! ring provider. Linux uses `WebPkiServerVerifier`. The lock contains no aws-lc-rs.
//!
//! Certificate signatures use `verify_signed_data` from rustls-webpki 0.103.17 `src/signed_data.rs`.
//! Rustls 0.23.48 `src/crypto/ring/mod.rs` supplies `SUPPORTED_SIG_ALGS.all`.
//! The verifier matches the certificate signature AlgorithmIdentifier byte for byte, then selects the issuer's
//! public-key AlgorithmIdentifier. The trust anchor's signature is unchecked. Its key checks the certificate below it.
//!
//! Certificate signature algorithms and their issuer keys:
//! Sources: rustls-webpki 0.103.17 `src/ring_algs.rs`; ids: rustls-pki-types 1.16.0 `src/data/`.
//! - ecdsa-with-SHA256 1.2.840.10045.4.3.2 (absent): id-ecPublicKey, P-256
//!   source: ECDSA_P256_SHA256 (alg-ecdsa-sha256.der, alg-ecdsa-p256.der)
//!
//! - ecdsa-with-SHA384 1.2.840.10045.4.3.3 (absent): id-ecPublicKey, P-256
//!   source: ECDSA_P256_SHA384 (alg-ecdsa-sha384.der, alg-ecdsa-p256.der)
//!
//! - ecdsa-with-SHA256 (absent): id-ecPublicKey, P-384
//!   source: ECDSA_P384_SHA256 (alg-ecdsa-sha256.der, alg-ecdsa-p384.der)
//!
//! - ecdsa-with-SHA384 (absent): id-ecPublicKey, P-384
//!   source: ECDSA_P384_SHA384 (alg-ecdsa-sha384.der, alg-ecdsa-p384.der)
//!
//! - Ed25519 1.3.101.112 (absent): Ed25519
//!   source: ED25519 (alg-ed25519.der)
//!
//! - RSASSA-PSS 1.2.840.113549.1.1.10 (SHA-256, MGF1 SHA-256, salt 32):
//!   rsaEncryption (NULL), 2048-8192 bits; source: RSA_PSS_2048_8192_SHA256_LEGACY_KEY (alg-rsa-pss-sha256.der)
//!
//! - RSASSA-PSS 1.2.840.113549.1.1.10 (SHA-384, MGF1 SHA-384, salt 48):
//!   rsaEncryption, 2048-8192 bits; source: RSA_PSS_2048_8192_SHA384_LEGACY_KEY (alg-rsa-pss-sha384.der)
//!
//! - RSASSA-PSS 1.2.840.113549.1.1.10 (SHA-512, MGF1 SHA-512, salt 64):
//!   rsaEncryption, 2048-8192 bits; source: RSA_PSS_2048_8192_SHA512_LEGACY_KEY (alg-rsa-pss-sha512.der)
//!
//! - sha256WithRSAEncryption 1.2.840.113549.1.1.11 (NULL): rsaEncryption, 2048-8192 bits
//!   source: RSA_PKCS1_2048_8192_SHA256 (alg-rsa-pkcs1-sha256.der)
//!
//! - sha384WithRSAEncryption 1.2.840.113549.1.1.12 (NULL): rsaEncryption, 2048-8192 bits
//!   source: RSA_PKCS1_2048_8192_SHA384 (alg-rsa-pkcs1-sha384.der)
//!
//! - sha512WithRSAEncryption 1.2.840.113549.1.1.13 (NULL): rsaEncryption, 2048-8192 bits
//!   source: RSA_PKCS1_2048_8192_SHA512 (alg-rsa-pkcs1-sha512.der)
//!
//! - sha256/384/512WithRSAEncryption (absent): rsaEncryption, 2048-8192 bits
//!   source: RSA_PKCS1_2048_8192_SHA*_ABSENT_PARAMS (rustls-webpki src/data/*-absent-params.der)
//!
//! Unsupported forms include sha1WithRSAEncryption, md5WithRSAEncryption, ecdsa-with-SHA1, ecdsa-with-SHA512,
//! SHA-224 forms, other PSS parameters, DSA, Ed448, P-521, other curves, and RSA-PSS (id-RSASSA-PSS) keys.
//! Ring 0.17.14 requires a modulus rounded up to whole bytes of at least 2048 bits.
//! `src/rsa/verification.rs` defines the minimum in `rsa_params!`.
//! `src/rsa/public_modulus.rs` limits the modulus to 8192 bits.
//! `src/rsa/public_exponent.rs` requires an odd exponent from 3 through 2^33 - 1.
//!
//! TLS handshake signature checks use rustls' `verify_tls12_signature` and `verify_tls13_signature`.
//! Rustls 0.23.48 defines them in `src/crypto/mod.rs` and `src/webpki/verify.rs`.
//! `SUPPORTED_SIG_ALGS.mapping` offers and accepts only the listed schemes.
//! The server key must be rsaEncryption from 2048 to 8192 bits, P-256, P-384, or Ed25519.
//!
//! - ecdsa_secp384r1_sha384: P-384 (P-256 in TLS 1.2); ring: ECDSA_P384_SHA384, ECDSA_P256_SHA384
//! - ecdsa_secp256r1_sha256: P-256 (P-384 in TLS 1.2); ring: ECDSA_P256_SHA256, ECDSA_P384_SHA256
//! - ed25519: Ed25519; ring: ED25519
//!
//! - rsa_pss_rsae_sha512 / sha384 / sha256: rsaEncryption, 2048-8192 bits
//!   ring: RSA_PSS_2048_8192_SHA512/384/256_LEGACY_KEY
//! - rsa_pkcs1_sha512 / sha384 / sha256: rsaEncryption, 2048-8192 bits
//!   ring: RSA_PKCS1_2048_8192_SHA512/384/256
//!
//! v0.2.5 pinned verifiers in omz-profile `src/tls.rs` and omz-setup `src/client.rs` checked the certificate pin,
//! then applied the handshake signature check. A pinned leaf with another key was refused.
//!
//! rustls-webpki 0.103.16 and later reject chains containing any of eight compromised subordinate CA keys,
//! regardless of trust roots. `src/verify_cert.rs` defines `DISTRUSTED_SPKIS`.
//! The advisory is RUSTSEC-2026-0382.

import { createHash, X509Certificate } from "node:crypto";
import type tls from "node:tls";

import { CertificateRefused } from "./http-transport.ts";

/// TLS handshake schemes accepted with ring, in rustls order.
/// Verifying clients use `WEBPKI_SIGALGS`. Clients with `danger_accept_invalid_certs` offer every scheme.
export const WEBPKI_SIGALGS = [
  "ecdsa_secp384r1_sha384",
  "ecdsa_secp256r1_sha256",
  "ed25519",
  "rsa_pss_rsae_sha512",
  "rsa_pss_rsae_sha384",
  "rsa_pss_rsae_sha256",
  "rsa_pkcs1_sha512",
  "rsa_pkcs1_sha384",
  "rsa_pkcs1_sha256",
].join(":");

/// Schemes offered by reqwest 0.13.5's `NoVerifier` in `src/tls.rs`.
/// `NoVerifier` checks nothing. The TLS library lacks Ed448, so the list excludes it.
export const ANY_SIGALGS = [
  "rsa_pkcs1_sha1",
  "ecdsa_sha1",
  "rsa_pkcs1_sha256",
  "ecdsa_secp256r1_sha256",
  "rsa_pkcs1_sha384",
  "ecdsa_secp384r1_sha384",
  "rsa_pkcs1_sha512",
  "ecdsa_secp521r1_sha512",
  "rsa_pss_rsae_sha256",
  "rsa_pss_rsae_sha384",
  "rsa_pss_rsae_sha512",
  "ed25519",
].join(":");

/// Public key kinds accepted by ring.
type KeyKind = "rsa" | "p256" | "p384" | "ed25519";

const ECDSA: readonly KeyKind[] = ["p256", "p384"];
const RSA: readonly KeyKind[] = ["rsa"];

/// Signature keys use the form `<OID>:<parameters' DER in hex>`.
/// An empty parameter field means parameters are absent.
/// The signature list above maps each algorithm to issuer-key kinds accepted by ring.
const SIGNATURES = new Map<string, readonly KeyKind[]>([
  ["1.2.840.10045.4.3.2:", ECDSA],
  ["1.2.840.10045.4.3.3:", ECDSA],
  ["1.3.101.112:", ["ed25519"]],
  ["1.2.840.113549.1.1.10:3034a00f300d06096086480165030402010500a11c301a06092a864886f70d010108300d06096086480165030402010500a203020120", RSA],
  ["1.2.840.113549.1.1.10:3034a00f300d06096086480165030402020500a11c301a06092a864886f70d010108300d06096086480165030402020500a203020130", RSA],
  ["1.2.840.113549.1.1.10:3034a00f300d06096086480165030402030500a11c301a06092a864886f70d010108300d06096086480165030402030500a203020140", RSA],
  ["1.2.840.113549.1.1.11:0500", RSA],
  ["1.2.840.113549.1.1.12:0500", RSA],
  ["1.2.840.113549.1.1.13:0500", RSA],
  ["1.2.840.113549.1.1.11:", RSA],
  ["1.2.840.113549.1.1.12:", RSA],
  ["1.2.840.113549.1.1.13:", RSA],
]);

/// SHA-256 fingerprints of eight SubjectPublicKeyInfo DER values distrusted by rustls-webpki 0.103.17.
/// Source files are in `src/data/distrusted/<name>.spki.der` and hold the SEQUENCE contents.
/// Full DER begins with `30 76`.
const DISTRUSTED = new Set([
  "ebed6475c2c2d80fcb199f3fe8dd6e6b3ce60b77eb15d4e42c3dec0c6f5b5105", // EMDVTLSCAG3B
  "49dd353dc2b919a3770645117d0e60c16115e7d1bc259eefe734b00ea434fe5f", // EMDVTLSCAG3C
  "e0254c7fcdc265e2f0f8a428dabb75ab4ae039b4872d62f5ee57f0877d5a8a41", // EMEVTLSCAG3B
  "5c0660a2b164910d8ff589c18e14552e9e0ec237dcefe2cb736d41a4811f81a0", // EMEVTLSCAG3C
  "ec4ffa1ad0ac88081314b7aaffef6a91f97cd57291bb5ba686c5415f5eb4f6b6", // EMOVCSCAG3B
  "92c063d67e8f14db71d288e11266ffdaf69cbf115f7bab14f3bc2f68d25e0e30", // EMOVCSCAG3C
  "43bffa19d6ef651451f6841e019931e96f6f2eaeff28ab4b6f1ce4576de2717b", // EMOVTLSCAG3B
  "63ecefee431d49523bc1136c4e72d0206a477086caf606cd5cf025686c109cf8", // EMOVTLSCAG3C
]);

type PeculiarX509 = typeof import("@peculiar/x509");

let peculiarModule: PeculiarX509 | undefined;

/// Loads `@peculiar/x509` on first use.
/// The CLI imports `core/http.ts` without loading the package until a certificate-chain check runs.
function peculiar(): PeculiarX509 {
  if (peculiarModule === undefined) {
    // Its dependency injection (tsyringe) needs the Reflect metadata polyfill evaluated first.
    require("reflect-metadata");
    peculiarModule = require("@peculiar/x509") as PeculiarX509;
  }
  return peculiarModule;
}

/// An AlgorithmIdentifier as @peculiar/asn1-x509 parses it: `parameters` undefined when absent, null for NULL.
interface AlgorithmIdentifier {
  algorithm: string;
  parameters?: ArrayBuffer | null;
}

/// @peculiar/x509 keeps its parse of the certificate in `asn` (protected in its typings).
interface ParsedCertificate {
  asn: { signatureAlgorithm: AlgorithmIdentifier };
}

/// `<OID>:<parameters' DER in hex>`, the form of [`SIGNATURES`].
function algorithmKey(id: AlgorithmIdentifier): string {
  const parameters = id.parameters === undefined ? "" : id.parameters === null ? "0500" : Buffer.from(id.parameters).toString("hex");
  return `${id.algorithm}:${parameters}`;
}

/// A public key's ring-supported kind and its label in a refusal.
interface Key {
  kind: KeyKind | undefined;
  text: string;
}

/// Identifies the ring-supported key kind in `cert`.
function keyOf(cert: X509Certificate): Key {
  let key: X509Certificate["publicKey"];
  try {
    key = cert.publicKey;
  } catch {
    return { kind: undefined, text: "a key the TLS library cannot read" };
  }
  const details = key.asymmetricKeyDetails ?? {};
  switch (key.asymmetricKeyType) {
    case "rsa": {
      const bits = details.modulusLength ?? 0;
      const exponent = details.publicExponent ?? 0n;
      if (Math.ceil(bits / 8) * 8 < 2048 || bits > 8192) return { kind: undefined, text: `an RSA key of ${bits} bits` };
      if (exponent < 3n || exponent > 2n ** 33n - 1n || exponent % 2n === 0n) return { kind: undefined, text: `an RSA key with exponent ${exponent}` };
      return { kind: "rsa", text: `an RSA key of ${bits} bits` };
    }
    case "ec":
      if (details.namedCurve === "prime256v1") return { kind: "p256", text: "a P-256 key" };
      if (details.namedCurve === "secp384r1") return { kind: "p384", text: "a P-384 key" };
      return { kind: undefined, text: `an EC key on ${details.namedCurve ?? "an unnamed curve"}` };
    case "ed25519":
      return { kind: "ed25519", text: "an Ed25519 key" };
    default:
      return { kind: undefined, text: `a key of type ${key.asymmetricKeyType ?? "unknown"}` };
  }
}

/// Names a chain certificate in refusal messages. Index 0 identifies the server certificate.
function which(index: number): string {
  return index === 0 ? "the server certificate" : `certificate ${index + 1} of the chain`;
}

/// Returns a refusal when ring's handshake signature schemes cannot use the server key.
function leafKeyRefusal(leaf: X509Certificate): CertificateRefused | undefined {
  const key = keyOf(leaf);
  if (key.kind !== undefined) return undefined;
  return new CertificateRefused(`invalid peer certificate: the server certificate has an unsupported public key (${key.text})`, "ERR_TLS_CERT_UNSUPPORTED_KEY");
}

/// Checks the server leaf's key for the handshake signature.
/// v0.2.5 pinned verifiers made the same check after matching the certificate pin.
/// Accepted keys are RSA from 2048 to 8192 bits, P-256, P-384, and Ed25519.
export function webpkiLeafKeyRefusal(leaf: Uint8Array): CertificateRefused | undefined {
  return leafKeyRefusal(new X509Certificate(leaf));
}

/// Checks a certificate chain accepted by the TLS library against webpki's chain rules.
/// Input certificates are DER ordered from the server certificate through its issuers.
/// A trusted anchor appears last when the chain reaches it.
/// Rejects distrusted keys, unsupported signatures or issuer keys, and server keys unusable for handshake signatures.
/// The anchor's self-signature is unchecked.
export function webpkiChainRefusal(chain: readonly Uint8Array[]): CertificateRefused | undefined {
  if (chain.length === 0) return undefined;
  const x509 = peculiar();
  const certs = chain.map((der) => new X509Certificate(der));
  const parsed = chain.map((der) => new x509.X509Certificate(der));
  for (const [index, cert] of parsed.entries()) {
    const spki = createHash("sha256").update(new Uint8Array(cert.publicKey.rawData)).digest("hex");
    if (DISTRUSTED.has(spki)) return new CertificateRefused(`invalid peer certificate: ${which(index)} has a distrusted public key`, "ERR_TLS_CERT_DISTRUSTED");
  }
  const last = certs.length - 1;
  const anchored = certs[last]?.checkIssued(certs[last]) === true;
  for (const [index, cert] of certs.entries()) {
    // The anchor's own signature is never checked; a lone self-issued certificate is checked with its own key, as
    // webpki checks a server certificate against the anchor made from it.
    if (anchored && index === last && index > 0) break;
    const algorithm = algorithmKey((parsed[index] as unknown as ParsedCertificate).asn.signatureAlgorithm);
    const name = cert.signatureAlgorithm ?? cert.signatureAlgorithmOid;
    const keys = SIGNATURES.get(algorithm);
    if (keys === undefined) {
      return new CertificateRefused(`invalid peer certificate: ${which(index)} is signed with an unsupported algorithm (${name})`, "ERR_TLS_CERT_UNSUPPORTED_SIGNATURE_ALGORITHM");
    }
    const issuer = index < last ? certs[index + 1] : anchored ? cert : undefined;
    if (issuer === undefined) continue;
    const key = keyOf(issuer);
    if (key.kind === undefined || !keys.includes(key.kind)) {
      return new CertificateRefused(`invalid peer certificate: ${which(index)} is signed by an unsupported key (${key.text}, ${name})`, "ERR_TLS_CERT_UNSUPPORTED_KEY");
    }
  }
  return certs[0] === undefined ? undefined : leafKeyRefusal(certs[0]);
}

/// Returns the TLS peer chain as DER, starting with the server certificate.
/// Follows `getPeerCertificate(true)` through `issuerCertificate` until a certificate repeats.
/// Returns an empty array when the server presents no certificate.
export function peerChain(socket: tls.TLSSocket): Uint8Array[] {
  const chain: Uint8Array[] = [];
  const seen = new Set<string>();
  let cert: tls.DetailedPeerCertificate | undefined = socket.getPeerCertificate(true);
  while (cert?.raw !== undefined) {
    const id = cert.raw.toString("base64");
    if (seen.has(id)) break;
    seen.add(id);
    chain.push(new Uint8Array(cert.raw));
    cert = cert.issuerCertificate;
  }
  return chain;
}
