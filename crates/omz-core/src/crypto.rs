use rustls::crypto::{CryptoProvider, ring};
use tracing::debug;

/// The rustls crypto provider behind every TLS connection of the server and the clients.
#[expect(
    deprecated,
    reason = "ring cross-compiles to every release target; rustls deprecated it only for lacking post-quantum key exchange"
)]
pub fn crypto_provider() -> CryptoProvider {
    ring::default_provider()
}

/// Makes [`crypto_provider`] the process default, which reqwest needs before it builds a client.
pub fn install_crypto_provider() {
    if crypto_provider().install_default().is_err() {
        debug!("a rustls crypto provider is already installed");
    }
}
