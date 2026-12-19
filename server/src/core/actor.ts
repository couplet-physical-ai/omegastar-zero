import { OmzError } from "./error.ts";

/// The realm role that holds every permission.
export const ADMIN = "admin";

/// The variants of [`Actor`], in their serde wire shape (`#[serde(tag = "kind", rename_all = "snake_case")]`).
export type ActorData =
  | { kind: "anonymous" }
  | { kind: "user"; id: string; email: string; roles: string[] }
  | { kind: "api_key"; key_id: string; owner: string; scopes: string[] }
  /// The holder of the setup token, before setup completes.
  | { kind: "setup" }
  /// Root on the server machine, with the local admin token over loopback; holds every permission.
  | { kind: "local_root" };

export type ActorKind = ActorData["kind"];

/// Who is making a request.
/// The auth middleware puts one in the request context (`c.get("actor")`); handlers read it with [`actorOf`].
/// Without credentials the actor is anonymous.
export class Actor {
  constructor(readonly data: ActorData) {}

  static anonymous(): Actor {
    return new Actor({ kind: "anonymous" });
  }

  static user(user: { id: string; email: string; roles: string[] }): Actor {
    return new Actor({ kind: "user", id: user.id, email: user.email, roles: [...user.roles] });
  }

  static apiKey(key: { key_id: string; owner: string; scopes: string[] }): Actor {
    return new Actor({ kind: "api_key", key_id: key.key_id, owner: key.owner, scopes: [...key.scopes] });
  }

  static setup(): Actor {
    return new Actor({ kind: "setup" });
  }

  static localRoot(): Actor {
    return new Actor({ kind: "local_root" });
  }

  /// Stable name of the variant, as stored in the audit log.
  kind(): ActorKind {
    return this.data.kind;
  }

  isAnonymous(): boolean {
    return this.data.kind === "anonymous";
  }

  /// The person behind the request: the user, or the owner of the API key.
  person(): string | undefined {
    switch (this.data.kind) {
      case "user":
        return this.data.id;
      case "api_key":
        return this.data.owner;
      case "anonymous":
      case "setup":
      case "local_root":
        return undefined;
    }
  }

  /// Whether the actor holds `permission`, a realm role or a `<module>:<read|write|admin>` role.
  /// Admins hold every permission; an API key holds only its scopes.
  can(permission: string): boolean {
    let granted: string[];
    switch (this.data.kind) {
      case "user":
        granted = this.data.roles;
        break;
      case "api_key":
        granted = this.data.scopes;
        break;
      case "anonymous":
      case "setup":
        return false;
      case "local_root":
        return true;
    }
    return granted.some((g) => g === ADMIN || g === permission);
  }

  /// Returns when [`Actor.can`] holds; throws `unauthorized` for anonymous callers, `forbidden` for the rest.
  require(permission: string): void {
    if (this.can(permission)) return;
    if (this.data.kind === "anonymous") throw OmzError.unauthorized();
    throw OmzError.forbidden(permission);
  }

  equals(other: Actor): boolean {
    return JSON.stringify(this.data) === JSON.stringify(other.data);
  }

  toJSON(): ActorData {
    return this.data;
  }
}

/// A person's email and group paths, for audiences that name people or groups.
export interface Membership {
  email: string;
  /// Full group paths such as `/teams/platform`.
  groups: string[];
}

/// Finds the [`Membership`] of a person by id. The server installs one with `AppState.setMembership`.
export type MembershipLookup = (
  state: import("./state.ts").AppState,
  person: string,
) => Promise<Membership>;
