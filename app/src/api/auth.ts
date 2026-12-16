import { api, ApiError } from "./client";

/** `GET /api/auth/providers`: the sign-in methods this server offers. */
export interface Providers {
  password: boolean;
  google: boolean;
  /** True only once the server has an active domain, since browsers refuse passkeys on an address. */
  passkey: boolean;
}

/** Reads a providers answer, so a server that predates passkeys still shows its password form. */
export function asProviders(data: unknown): Providers {
  const value = (data ?? {}) as Partial<Record<keyof Providers, unknown>>;
  return {
    password: value.password !== false,
    google: value.google === true,
    passkey: value.passkey === true,
  };
}

export const loadProviders = (): Promise<Providers> => api.get<unknown>("/api/auth/providers").then(asProviders);

/** The body of a successful sign-in, from `/api/auth/login` or a claimed handoff. */
export interface LoginAnswer {
  session?: string;
}

export type HandoffMethod = "passkey" | "google";

/** `POST /api/auth/handoff`: a sign-in the system browser finishes for the desktop or phone app. */
export interface Handoff {
  id: string;
  url: string;
  poll_token: string;
  expires_at: string;
}

export type Claim = { status: "pending" } | { status: "signed_in"; answer: LoginAnswer } | { status: "expired" };

export const startHandoff = (method: HandoffMethod): Promise<Handoff> => api.post<Handoff>("/api/auth/handoff", { method });

/** Asks once whether the browser finished: 202 pending, 200 with the session, 410 once it expired or was used. */
export async function claimHandoff(handoff: Handoff): Promise<Claim> {
  try {
    const answer = await api.post<(LoginAnswer & { status?: string }) | undefined>(
      `/api/auth/handoff/${encodeURIComponent(handoff.id)}/claim`,
      { poll_token: handoff.poll_token },
    );
    if (answer && typeof answer.session === "string") return { status: "signed_in", answer };
    return { status: "pending" };
  } catch (failure) {
    if (failure instanceof ApiError && (failure.status === 410 || failure.status === 404)) return { status: "expired" };
    throw failure;
  }
}

/** Where the web app sends the browser to sign in with a passkey; it comes back to `back`. */
export function passkeyStartPath(back: string): string {
  const target = back.startsWith("/") && !back.startsWith("//") ? back : "/";
  return `/api/auth/passkey/start?return=${encodeURIComponent(target)}`;
}
