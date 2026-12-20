/**
 * The docs refusals, each with its code and hint. They are `OmzError.domain` values, so every route
 * answers `{"error":{"code","message","hint"}}`.
 */
import { compareUtf8, OmzError } from "../../core/index.ts";

import { Level } from "./level.ts";

/** The caller carries no principals: anonymous, the setup token, or a person People does not list as active. */
export function verifiedRequired(): OmzError {
  return OmzError.domain(
    403,
    "docs_verified_required",
    "docs need a signed-in, active person",
    "Sign in, or use an API key made by an active person; the setup token carries no docs access.",
  );
}

/** The caller can see the target but the action needs `needed`. */
export function levelRequired(needed: Level): OmzError {
  return OmzError.domain(
    403,
    "docs_level_required",
    `this needs ${Level.name(needed)} access`,
    "Ask a page or space admin for more access (Share, then Request access).",
  );
}

/** A page that does not exist, is hidden from the caller or is in the trash: one answer for all three. */
export function pageNotFound(): OmzError {
  return OmzError.notFound("page");
}

/** A space that does not exist or that the caller cannot see. */
export function spaceNotFound(): OmzError {
  return OmzError.notFound("space");
}

/** A client-supplied id that is already used, visible or not: one body for every case. */
export function idTaken(): OmzError {
  return OmzError.domain(
    409,
    "docs_id_taken",
    "that id is already used",
    "Generate a fresh UUIDv7 for the new record, or leave `id` out and use the one the server returns.",
  );
}

/** A page with this id was deleted forever; the id is never used again. */
export function idRetired(): OmzError {
  return OmzError.domain(
    409,
    "docs_id_retired",
    "that id belonged to a page deleted forever and is never used again",
    "Mint a new UUIDv7 for the page, or leave `id` out and use the one the server returns.",
  );
}

/** A change in an archived space by someone below admin. */
export function archived(): OmzError {
  return OmzError.domain(
    409,
    "docs_archived",
    "this space is archived",
    'Ask a space admin to unarchive it (PATCH /api/v1/docs/spaces/{key} {"archived": false}).',
  );
}

/** Access in a personal space names its owner and nobody else. */
export function personalPrivate(): OmzError {
  return OmzError.domain(
    409,
    "docs_personal_space_private",
    "personal spaces are yours alone: nobody else can be given access",
    "Move the page to a team space to share it.",
  );
}

/** Principals in no accepted form (an address, a name, garbage), all named in the message. */
export function principalForm(bad: readonly string[]): OmzError {
  return OmzError.domain(
    422,
    "docs_principal_form",
    `principals must be everyone, kind:<uuid> or role:<name>: ${listed(bad)}`,
    "Name people as person:<uuid>, units as department:<uuid>, team:<uuid> or group:<uuid>, roles as " +
      "role:<name>; GET /api/v1/docs/principals returns ready-made keys.",
  );
}

/** Principals naming no active person, no current department or team, or no group. */
export function unknownPrincipals(bad: readonly string[]): OmzError {
  return OmzError.domain(
    422,
    "docs_unknown_principals",
    `principals name no active person, current department, team or group: ${listed(bad)}`,
    "Pick people and units from GET /api/v1/docs/principals; nothing was written.",
  );
}

// Sorted by bytes (Rust `String` order), each key once.
function listed(keys: readonly string[]): string {
  const sorted = keys.toSorted(compareUtf8);
  const out: string[] = [];
  for (const key of sorted) {
    if (out[out.length - 1] !== key) out.push(key);
  }
  return out.join(", ");
}
