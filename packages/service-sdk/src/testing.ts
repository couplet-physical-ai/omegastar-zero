// Test helpers: an issuer with its own key that mints actor tokens the way the server does.
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";

import { ACTOR_HEADER, type ActorClaims, type JsonWebKeySet, type VerifyOptions, configure, ISSUER } from "./actor";

export interface MintInput extends Partial<Omit<ActorClaims, "iat" | "exp" | "jti">> {
  /** Seconds until the token expires; 60 like the server, negative for an expired one. */
  expiresIn?: number;
}

export interface TestIssuer {
  moduleId: string;
  jwks: JsonWebKeySet;
  /** Options for `verifyActor` and the middleware that trust this issuer. */
  options: VerifyOptions;
  /** A signed actor token; anything left out gets a test person's values. */
  mint(input?: MintInput): string;
  /** `{"x-omz-actor": token}`, ready for a request. */
  headers(input?: MintInput): Record<string, string>;
  /** Makes every later check trust this issuer, as if the server had signed. */
  install(): void;
}

/** A fresh key pair and a minting function for module `moduleId`. */
export function createTestIssuer(moduleId = process.env.OMZ_MODULE_ID ?? "test"): TestIssuer {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const kid = randomUUID().slice(0, 16);
  const x = publicKey.export({ format: "jwk" }).x;
  const jwks: JsonWebKeySet = { keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid, x }] };
  const options: VerifyOptions = { jwks, moduleId };
  const mint = (input: MintInput = {}): string => {
    const { expiresIn = 60, ...given } = input;
    const now = Math.floor(Date.now() / 1000);
    const claims: ActorClaims = {
      iss: ISSUER,
      aud: moduleId,
      sub: "00000000-0000-7000-8000-000000000001",
      email: "ada@example.com",
      name: "Ada Example",
      permissions: [`${moduleId}:read`],
      actor_type: "user",
      jti: randomUUID(),
      ...given,
      iat: now,
      exp: now + expiresIn,
    };
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const input64 = `${part({ alg: "EdDSA", typ: "JWT", kid })}.${part(claims)}`;
    const signature = sign(null, Buffer.from(input64), privateKey).toString("base64url");
    return `${input64}.${signature}`;
  };
  return {
    moduleId,
    jwks,
    options,
    mint,
    headers: (input) => ({ [ACTOR_HEADER]: mint(input) }),
    install: () => configure(options),
  };
}
