//! The Omegastar Zero HTTP server (the TypeScript port of `omz-server`).
//! It puts every module's routes behind one auth layer and adds health, the module registry API,
//! the web app and TLS.

export { healthz, listModules, noRoute, openapi, setModule } from "./api.ts";
export * as modules from "./modules.ts";
export { asError, jsonRejections, RETRY_SECONDS } from "./rejections.ts";
export { authenticate, boot, enabledGate, router, stamp } from "./router.ts";
export { serve, serveCommand, ServeError } from "./serve.ts";
export { webApp } from "./web.ts";
