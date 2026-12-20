import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createHash, X509Certificate } from "node:crypto";
import { join } from "node:path";
import tls from "node:tls";

import { isConnectOrTimeout } from "./error.ts";
import { HttpClient, webpkiLeafRefusal } from "./http.ts";

// The v0.2.5 Rust client used rustls webpki to verify server certificates.
// Under a trusted root, BoringSSL accepts a CA presented as the server certificate and a leaf without subjectAltName.
// rustls webpki rejects both cases and does not fall back to CN.
// Platform-mode HttpClient enforces both checks before writing request bytes.

const dir = join(import.meta.dir, "testdata", "tls");
const root = readFileSync(join(dir, "root.pem"), "utf8");
const pem = (name: string): string => readFileSync(join(dir, `${name}.pem`), "utf8");
const der = (name: string): Uint8Array => new X509Certificate(pem(name)).raw;

interface Served {
  port: number;
  bytes: () => number;
  close: () => void;
}

const servers: tls.Server[] = [];
afterAll(() => {
  for (const server of servers) server.close();
});

/// A TLS server presenting `name`'s certificate that counts the application bytes it receives.
async function serve(name: string): Promise<Served> {
  const combined = pem(name);
  let bytes = 0;
  const server = tls.createServer({ cert: combined, key: combined }, (socket) => {
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok");
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return { port, bytes: () => bytes, close: () => server.close() };
}

async function outcome(client: HttpClient, port: number): Promise<{ status?: number; error?: Error }> {
  try {
    const response = await client.fetch(`https://localhost:${port}/`);
    await response.text();
    return { status: response.status };
  } catch (error) {
    return { error: error as Error };
  }
}

function errorCode(error: Error | undefined): unknown {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && code.startsWith("ERR_TLS_CERT_")) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

describe("webpki's refusals on top of BoringSSL (platform mode)", () => {
  test("a CA-issued leaf with subjectAltName is accepted", async () => {
    const server = await serve("good");
    const result = await outcome(new HttpClient({ ca: root }), server.port);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(200);
    expect(server.bytes()).toBeGreaterThan(0);
  });

  test("a CA certificate presented as the server's own is refused before any request byte", async () => {
    const server = await serve("caleaf");
    expect(new X509Certificate(pem("caleaf")).ca).toBe(true);
    const result = await outcome(new HttpClient({ ca: root }), server.port);
    expect(result.status).toBeUndefined();
    expect(errorCode(result.error)).toBe("ERR_TLS_CERT_CA_USED_AS_END_ENTITY");
    expect(isConnectOrTimeout(result.error)).toBe(true);
    expect(server.bytes()).toBe(0);
  });

  test("a leaf without subjectAltName is refused before any request byte (no CN fallback)", async () => {
    const server = await serve("nosan");
    expect(new X509Certificate(pem("nosan")).subjectAltName).toBeUndefined();
    const result = await outcome(new HttpClient({ ca: root }), server.port);
    expect(result.status).toBeUndefined();
    expect(errorCode(result.error)).toBe("ERR_TLS_CERT_NO_SUBJECT_ALT_NAME");
    expect(isConnectOrTimeout(result.error)).toBe(true);
    expect(server.bytes()).toBe(0);
  });

  test("a pinned certificate is checked by its pin alone, as Rust's pinned verifier did", async () => {
    const server = await serve("caleaf");
    const pin = createHash("sha256").update(der("caleaf")).digest("hex");
    const result = await outcome(new HttpClient({ pinned: pin }), server.port);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(200);
  });

  test("acceptInvalidCerts accepts both, as reqwest's danger_accept_invalid_certs did", async () => {
    for (const name of ["caleaf", "nosan"]) {
      const server = await serve(name);
      const result = await outcome(new HttpClient({ acceptInvalidCerts: true }), server.port);
      expect(result.status).toBe(200);
    }
  });
});

describe("webpkiLeafRefusal (for clients verifying through another library)", () => {
  test("refuses a CA certificate as the leaf and a leaf without subjectAltName; accepts a CA-issued leaf", () => {
    expect(webpkiLeafRefusal(der("good"))).toBeUndefined();
    expect(webpkiLeafRefusal(der("caleaf"))?.code).toBe("ERR_TLS_CERT_CA_USED_AS_END_ENTITY");
    expect(webpkiLeafRefusal(der("nosan"))?.code).toBe("ERR_TLS_CERT_NO_SUBJECT_ALT_NAME");
  });
});
