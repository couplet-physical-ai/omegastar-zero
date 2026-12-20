// Room tokens: HS256 JWTs that Jitsi's Prosody accepts for the authenticated domain.
// The daemon signs one per caller and room; it always names the caller, never a shared account.

import { errors, type JWTPayload, jwtVerify, SignJWT } from "jose";
import { z } from "zod";

import { decodeBase64UrlNoPad, deserializeJson } from "../../core/index.ts";

/** `iss`, which Prosody checks against `JWT_ACCEPTED_ISSUERS` and `JWT_APP_ID`. */
export const ISSUER = "omz";
/** `aud`, which Prosody checks against `JWT_ACCEPTED_AUDIENCES`. */
export const AUDIENCE = "jitsi";
/** `sub`: the XMPP domain of signed-in people. */
export const XMPP_DOMAIN = "meet.jitsi";
/** How long a token lasts, in seconds. It only has to last until the join; the call itself goes on. */
export const LIFETIME = 3600;
/** Clock skew that `nbf` allows for. */
const SKEW = 10;
/** Longest room name, as in a slug. */
export const MAX_ROOM = 64;

/** The variants of the Rust `TokenError`. */
export type TokenErrorKind = "Malformed" | "Encoding" | "Signature" | "Expired" | "Json";

const TOKEN_MESSAGES: Record<TokenErrorKind, string> = {
  Malformed: "not a JWT",
  Encoding: "a JWT part is not base64url",
  Signature: "the signature does not match",
  Expired: "the token is expired or not valid yet",
  Json: "cannot encode the claims",
};

/** Why a token cannot be made or read. `message` is the Rust `Display` text, `cause` its source. */
export class TokenError extends Error {
  readonly kind: TokenErrorKind;

  constructor(kind: TokenErrorKind, cause?: Error) {
    super(TOKEN_MESSAGES[kind], cause === undefined ? undefined : { cause });
    this.name = "TokenError";
    this.kind = kind;
  }
}

/** What the token lets its holder do in the room. */
export type Role = "Moderator" | "Member";
export const Role = {
  /** Can mute, remove and let people in. */
  Moderator: "Moderator",
  Member: "Member",
} as const satisfies Record<Role, Role>;

/** The person a token is for. `id` is a UUID. */
export interface Caller {
  id: string;
  name: string;
  email: string;
}

export interface Claims {
  iss: string;
  aud: string;
  sub: string;
  /** The one room the token opens. */
  room: string;
  iat: number;
  nbf: number;
  exp: number;
  context: Context;
}

export interface Context {
  user: User;
  features: Features;
}

export interface User {
  id: string;
  name: string;
  email: string;
  moderator: boolean;
}

export interface Features {
  recording: boolean;
  livestreaming: boolean;
}

/** Claims for `caller` in `room`, issued at `now` (Unix seconds) and valid for {@link LIFETIME}. */
export function newClaims(caller: Caller, room: string, role: Role, now: number): Claims {
  return {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: XMPP_DOMAIN,
    room,
    iat: now,
    nbf: now - SKEW,
    exp: now + LIFETIME,
    context: {
      user: {
        // Uuid's Display: lowercase and hyphenated.
        id: caller.id.toLowerCase(),
        name: caller.name,
        email: caller.email,
        moderator: role === Role.Moderator,
      },
      features: {
        recording: false,
        livestreaming: false,
      },
    },
  };
}

/** `Claims::new` of the Rust code, as `Claims.new(caller, room, role, now)`. */
export const Claims = { new: newClaims } as const;

/** The claims in struct field order, so the payload is the compact JSON serde wrote. */
function ordered(claims: Claims): Claims {
  const { user, features } = claims.context;
  return {
    iss: claims.iss,
    aud: claims.aud,
    sub: claims.sub,
    room: claims.room,
    iat: claims.iat,
    nbf: claims.nbf,
    exp: claims.exp,
    context: {
      user: { id: user.id, name: user.name, email: user.email, moderator: user.moderator },
      features: { recording: features.recording, livestreaming: features.livestreaming },
    },
  };
}

function keyBytes(secret: string | Uint8Array): Uint8Array {
  return typeof secret === "string" ? new TextEncoder().encode(secret) : secret;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** The signed token. */
export async function signToken(claims: Claims, secret: string | Uint8Array): Promise<string> {
  let builder: SignJWT;
  try {
    builder = new SignJWT(ordered(claims) as unknown as JWTPayload).setProtectedHeader({ alg: "HS256", typ: "JWT" });
  } catch (error) {
    throw new TokenError("Json", asError(error));
  }
  try {
    return await builder.sign(keyBytes(secret));
  } catch (error) {
    // jose refuses a zero-length key; a payload JSON cannot hold is a `Json` error, as serde's was.
    throw new TokenError(error instanceof TypeError ? "Json" : "Signature", asError(error));
  }
}

/** What the derived `Deserialize` checked: every field present and typed (`i64` as a safe integer), others ignored. */
const ClaimsSchema = z.object({
  iss: z.string(),
  aud: z.string(),
  sub: z.string(),
  room: z.string(),
  iat: z.int(),
  nbf: z.int(),
  exp: z.int(),
  context: z.object({
    user: z.object({ id: z.string(), name: z.string(), email: z.string(), moderator: z.boolean() }),
    features: z.object({ recording: z.boolean(), livestreaming: z.boolean() }),
  }),
});

/** `URL_SAFE_NO_PAD.decode` of one token part: unused low bits of the last symbol must be zero. */
function decodePart(part: string): Uint8Array {
  try {
    // The `=` padding jose accepts stays accepted; the symbols before it are read strictly.
    return decodeBase64UrlNoPad(part.replace(/=+$/, ""));
  } catch (error) {
    throw new TokenError("Encoding", asError(error));
  }
}

/** The signature part as v0.2.5 decoded it, before the HMAC: a `Malformed` token is left to jose. */
function checkSignature(token: string): void {
  const dot = token.lastIndexOf(".");
  if (dot >= 0 && token.slice(0, dot).includes(".")) {
    decodePart(token.slice(dot + 1));
  }
}

/**
 * `serde_json::from_slice::<Claims>` of the payload part, once the HMAC matched.
 * A time written as a float (`1000.0`, `2e3`) is a `Json` error.
 * So is a number out of `f64` range anywhere, even in an ignored claim.
 */
function readClaims(token: string): void {
  const bytes = decodePart(token.split(".")[1] ?? "");
  try {
    deserializeJson(bytes, ClaimsSchema, { paths: false });
  } catch (error) {
    throw new TokenError("Json", asError(error));
  }
  const float = floatTime(new TextDecoder().decode(bytes));
  if (float !== null) throw new TokenError("Json", new Error(`invalid type: floating point \`${float}\`, expected i64`));
}

/** `iat`, `nbf` or `exp` written as a JSON float (`1000.0`, `2e3`) at the top level, which serde refuses for an i64. */
function floatTime(text: string): string | null {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth--;
    else if (c === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      const key = text.slice(i + 1, end);
      i = end;
      if (depth !== 1 || !["iat", "nbf", "exp"].includes(key)) continue;
      const value = /^\s*:\s*(-?[0-9][0-9.eE+-]*)/.exec(text.slice(end + 1));
      if (value?.[1] !== undefined && /[.eE]/.test(value[1])) return value[1];
    }
  }
  return null;
}

function parseClaims(payload: unknown): Claims {
  const parsed = ClaimsSchema.safeParse(payload);
  if (!parsed.success) {
    throw new TokenError("Json", parsed.error);
  }
  return parsed.data;
}

/** The Rust `TokenError` kind closest to a jose failure. Rust read the claims before the times, so do we. */
function tokenError(error: unknown, token: string): TokenError {
  const code = (error as { code?: unknown }).code;
  if (error instanceof errors.JWTExpired || error instanceof errors.JWTClaimValidationFailed) {
    readClaims(token);
    parseClaims(error.payload);
    return new TokenError(error.reason === "check_failed" ? "Expired" : "Json", error);
  }
  switch (code) {
    case "ERR_JWS_INVALID":
      return new TokenError(token.split(".").length < 3 ? "Malformed" : "Encoding", asError(error));
    case "ERR_JWT_INVALID":
      return new TokenError("Json", asError(error));
    case "ERR_JOSE_ALG_NOT_ALLOWED":
    case "ERR_JOSE_NOT_SUPPORTED":
      return new TokenError("Malformed", asError(error));
    default:
      return new TokenError("Signature", asError(error));
  }
}

/** The claims of `token` when its signature matches `secret` and it is valid at `now`. */
export async function verifyToken(token: string, secret: string | Uint8Array, now: number): Promise<Claims> {
  checkSignature(token);
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, keyBytes(secret), {
      algorithms: ["HS256"],
      currentDate: new Date(now * 1000),
    }));
  } catch (error) {
    throw tokenError(error, token);
  }
  readClaims(token);
  return parseClaims(payload);
}

/**
 * Whether `room` can name a Jitsi room here: 1 to 64 lowercase letters, digits, `-` and `_`,
 * starting with a letter or digit. Zulip's call button makes 15-digit names.
 */
export function validRoom(room: string): boolean {
  return /^[a-z0-9][a-z0-9_-]*$/.test(room) && room.length <= MAX_ROOM;
}
