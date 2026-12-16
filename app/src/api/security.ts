import { api } from "./client";

export interface Passkey {
  id: string;
  label: string;
  created_at: string | null;
  last_used_at: string | null;
}

/** `GET /api/me/security`: how the signed-in person can sign in. */
export interface Security {
  password: boolean;
  /** The password is temporary, as after an admin reset, and must be changed at the next sign-in. */
  password_temporary: boolean;
  passkeys: Passkey[];
  passkeys_available: boolean;
  unavailable_reason: "no_domain" | null;
  /** Identity providers the account is linked to, such as `google`. */
  linked: string[];
}

const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

/** Reads a security answer defensively: a field the server leaves out never breaks the page. */
export function asSecurity(data: unknown): Security {
  const value = (data ?? {}) as Record<string, unknown>;
  const passkeys = Array.isArray(value.passkeys) ? value.passkeys : [];
  return {
    password: value.password === true,
    password_temporary: value.password_temporary === true,
    passkeys: passkeys.flatMap((item: unknown) => {
      const entry = (item ?? {}) as Record<string, unknown>;
      const id = text(entry.id);
      if (!id) return [];
      return [{ id, label: text(entry.label) ?? "Passkey", created_at: text(entry.created_at), last_used_at: text(entry.last_used_at) }];
    }),
    passkeys_available: value.passkeys_available === true,
    unavailable_reason: value.unavailable_reason === "no_domain" ? "no_domain" : null,
    linked: Array.isArray(value.linked) ? value.linked.filter((item): item is string => typeof item === "string" && item.length > 0) : [],
  };
}

export const loadSecurity = (): Promise<Security> => api.get<unknown>("/api/me/security").then(asSecurity);

/** A Keycloak page that registers a passkey, then returns the browser to `back`. */
/** `back` is the app path the browser returns to; null makes the server end on a page that says to go back to the app. */
export const registerPasskey = (back: string | null): Promise<{ url: string }> =>
  api.post<{ url: string }>("/api/me/passkeys/register", back === null ? {} : { return: back });

export const renamePasskey = (id: string, label: string): Promise<unknown> =>
  api.patch(`/api/me/passkeys/${encodeURIComponent(id)}`, { label });

export const deletePasskey = (id: string): Promise<unknown> => api.del(`/api/me/passkeys/${encodeURIComponent(id)}`);

/** Changes the password (`current` set) or sets a first one (passkey-only accounts). */
export const savePassword = (next: string, current?: string): Promise<unknown> =>
  api.post("/api/me/password", current === undefined ? { new: next } : { current, new: next });

/** Stops using a password: from then on the person signs in with a passkey only. */
export const stopPassword = (): Promise<unknown> => api.del("/api/me/password");

/** `POST /api/v1/access/users/{id}/password`: the server answers the password it generated, shown once. */
export const resetUserPassword = (userId: string, body: { password?: string; temporary: boolean }): Promise<{ password?: string } | undefined> =>
  api.post<{ password?: string } | undefined>(`/api/v1/access/users/${encodeURIComponent(userId)}/password`, body);

export const clearUserPasskeys = (userId: string): Promise<unknown> => api.del(`/api/v1/access/users/${encodeURIComponent(userId)}/passkeys`);
