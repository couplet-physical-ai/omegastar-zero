//! What the blocking pool's task files may import from core. A task file runs inside every pool worker, so it
//! imports from here, never from `index.ts`: that would load the whole server core into each worker and close
//! the cycle index → blocking → blocking-tasks → task file → index. Nothing reachable from this file may import
//! hono, postgres, `db.ts` or `state.ts` (`cli-imports.test.ts` checks it).

export { type ErrorKind, OmzError } from "./error.ts";
export { compareUtf8, F64, jsonText, parseJson, parseJsonBytes, sortKeys } from "./json.ts";
export { type Failure, fromFailure, toFailure, withTransfer } from "./blocking.ts";
export { parseUuid } from "./uuid.ts";
