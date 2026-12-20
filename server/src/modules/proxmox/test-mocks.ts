// Tests use stand-ins for missing `../../lib/profile`, `../identity`, `../notify`, and `../setup` modules.
// Available real modules remain in use. Each test calls `installMocks()` before dynamically importing its module.
// The stand-ins are then in place before those imports resolve.
//
// The pinned client mirrors `omz_profile::pinned_client`.
// A fingerprint accepts only a leaf certificate with a matching SHA-256, regardless of its signer.
// Without a fingerprint, the client trusts the system certificate store.

import { mock } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { connect } from "node:tls";

/** The SHA-256 of the leaf certificate `host:port` presents, lowercase hex. */
export function peerFingerprint(host: string, port: number, signal?: AbortSignal | null): Promise<string> {
  return new Promise((resolve, reject) => {
    // Test stand-in for lib/profile's pinned client: the leaf is trusted by its SHA-256 pin (checked below), as
    // omz_profile's pinned reqwest client did, so chain verification is off on purpose.
    const socket = connect({ host, port, rejectUnauthorized: false });
    const stop = (): void => {
      socket.destroy();
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", stop, { once: true });
    socket.once("secureConnect", () => {
      const raw = socket.getPeerCertificate().raw;
      socket.end();
      signal?.removeEventListener("abort", stop);
      resolve(createHash("sha256").update(raw).digest("hex"));
    });
    socket.once("error", (error) => {
      signal?.removeEventListener("abort", stop);
      reject(error);
    });
  });
}

/** An error whose code says the certificate was refused, as rustls' `InvalidCertificate`. */
function notPinned(): Error {
  return Object.assign(new Error("invalid peer certificate: the certificate is not the pinned one"), {
    code: "ERR_TLS_CERT_NOT_PINNED",
  });
}

interface Client {
  fetch(url: string, init?: RequestInit): Promise<Response>;
}

export function pinnedClient(fingerprint: string | null): Client {
  const pin = fingerprint === null || fingerprint === "" ? null : fingerprint;
  return {
    async fetch(url: string, init: RequestInit = {}): Promise<Response> {
      const target = new URL(url);
      if (pin === null || target.protocol !== "https:") return fetch(url, init);
      const host = target.hostname.replace(/^\[|\]$/g, "");
      const seen = await peerFingerprint(host, Number(target.port || 443), init.signal);
      if (seen !== pin) throw notPinned();
      return fetch(url, { ...init, tls: { rejectUnauthorized: false } } as RequestInit);
    },
  };
}

export type Certificate = { kind: "Trusted" } | { kind: "Untrusted"; fingerprint: string };

export async function probeCertificate(url: string): Promise<Certificate> {
  const health = `${url.replace(/\/+$/, "")}/healthz`;
  try {
    await fetch(health, { signal: AbortSignal.timeout(10_000) });
    return { kind: "Trusted" };
  } catch {
    const target = new URL(health);
    const host = target.hostname.replace(/^\[|\]$/g, "");
    const fingerprint = await peerFingerprint(host, Number(target.port || 443), AbortSignal.timeout(10_000));
    return { kind: "Untrusted", fingerprint };
  }
}

/** Notifications the stand-in `send` received. */
export const sent: { person: string; notification: unknown }[] = [];

let installed = false;

/** Why the module at `path` (relative to this directory) cannot be used yet, or null when it loads. */
async function unusable(path: string): Promise<string | null> {
  if (!existsSync(new URL(path, import.meta.url).pathname)) return "missing";
  try {
    await import(path);
    return null;
  } catch (error) {
    return `does not load: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Stands in for the setup module's `Setup` class, which no test constructs. */
function SetupStub(): void {}

async function stand(path: string, make: () => Record<string, unknown>): Promise<void> {
  const why = await unusable(path);
  if (why === null) return;
  stood.push(`${path} (${why})`);
  mock.module(path, make);
}

/** The paths that got a stand-in, and why, for the test report. */
export const stood: string[] = [];

export async function installMocks(): Promise<void> {
  if (installed) return;
  installed = true;
  await stand("../../lib/profile/index.ts", () => ({ pinnedClient, probeCertificate }));
  // Bun keeps one mock per path in a test process and uses the first factory's exports.
  // These stand-ins also export the names used by `sign/test-support.ts`.
  // Either test helper can load first.
  await stand("../identity/index.ts", () => ({
    PUBLIC_URL_SETTING: "access.public_url",
    Keycloak: {
      new: () => Promise.reject(new Error("no Keycloak in tests")),
    },
  }));
  await stand("../notify/index.ts", () => ({
    Kind: { Module: "module" },
    Notification: {
      new: (kind: string, title: string, body: string, url: string) => ({
        kind,
        title,
        subtitle: null,
        body,
        url,
        actor: null,
        thread: null,
        category: null,
        chat: null,
        data: null,
      }),
    },
    send: (_state: unknown, person: string, notification: unknown) => {
      sent.push({ person, notification });
      return Promise.resolve(null);
    },
  }));
  await stand("../setup/index.ts", () => ({
    running: () => undefined,
    hostnames: {
      register: () => Promise.reject(new Error("no host registry in tests")),
      unregister: () => Promise.resolve(false),
    },
    Setup: SetupStub,
  }));
}

/**
 * Puts the stand-ins in place for the modules that are missing or do not load yet; await it before importing any
 * module file.
 */