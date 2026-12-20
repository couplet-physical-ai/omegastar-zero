import { expect, test } from "bun:test";

import { idTokenClaims } from "./lock-google.ts";

function jwt(claims: object): string {
  return `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
}

test("Google's claims come from the id_token of the token response Keycloak kept, JSON or form", () => {
  const claims = { email: "ann@allowed.test", email_verified: true, hd: "allowed.test" };
  expect(idTokenClaims(JSON.stringify({ access_token: "a", id_token: jwt(claims) }))).toEqual(claims);
  expect(idTokenClaims(`access_token=a&id_token=${jwt(claims)}`)).toEqual(claims);
  // No ID token: nothing to decide on.
  expect(idTokenClaims(JSON.stringify({ access_token: "a" }))).toBeUndefined();
  expect(idTokenClaims("not a token")).toBeUndefined();
  // An ID token without Google's claims as Google sends them: no claims, so the lock refuses.
  expect(idTokenClaims(JSON.stringify({ id_token: "x.y.z" }))).toEqual({});
  expect(idTokenClaims(JSON.stringify({ id_token: jwt({ email: "x@allowed.test", email_verified: "yes" }) }))).toEqual({});
});
