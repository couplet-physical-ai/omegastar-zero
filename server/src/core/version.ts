import pkg from "../../package.json" with { type: "json" };

/// The release this server is, as `CARGO_PKG_VERSION` was in the Rust build.
/// `bun build --compile` inlines it; `server/build/compile.ts` checks it matches the release tag.
export const VERSION: string = pkg.version;

/// `omegastar-zero/<version>`, the User-Agent of every outgoing request.
export const USER_AGENT = `omegastar-zero/${VERSION}`;
