import { Actor } from "./actor.ts";
import { OmzError } from "./error.ts";
import type { AppState } from "./state.ts";

/// Resolves the request headers to the [`Actor`] making the request.
/// Missing credentials give `Actor.anonymous()`; credentials that do not check out throw `OmzError.unauthorized()`.
/// The server runs the one stored in `AppState` on every request.
export type Authenticator = (state: AppState, headers: Headers) => Promise<Actor>;

/// Accepts only `Authorization: Setup <token>` while the server is in setup mode.
export const setupAuthenticator: Authenticator = (state, headers) => {
  try {
    return Promise.resolve(setupActor(state, headers));
  } catch (error) {
    return Promise.reject(error);
  }
};

/// A header value as `HeaderValue::to_str` would return it.
/// Returns `undefined` when absent or when it contains bytes outside visible ASCII and tabs.
export function headerStr(headers: Headers, name: string): string | undefined {
  const value = headers.get(name);
  if (value === null || !/^[\t\x20-\x7e]*$/.test(value)) return undefined;
  return value;
}

/// The `Actor.setup()` check on its own, for authenticators that handle other schemes first.
export function setupActor(state: AppState, headers: Headers): Actor {
  const value = headerStr(headers, "authorization");
  if (value === undefined || !value.startsWith("Setup ")) return Actor.anonymous();
  const token = value.slice("Setup ".length);
  const expected = state.config().setupToken;
  if (expected !== undefined && state.mode() === "setup" && expected.expose() === token) {
    return Actor.setup();
  }
  throw OmzError.unauthorized();
}
