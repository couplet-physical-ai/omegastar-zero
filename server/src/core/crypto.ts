/// Rust picked one rustls crypto provider (ring) for every TLS connection of the server and the clients.
/// Bun brings its own TLS stack (BoringSSL), so there is nothing to choose or install here; these
/// stay so callers ported from Rust keep their shape.
export interface CryptoProvider {
  readonly name: "boringssl";
}

export function cryptoProvider(): CryptoProvider {
  return { name: "boringssl" };
}

/// No-op: Bun's TLS stack is always installed.
export function installCryptoProvider(): void {}
