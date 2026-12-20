// tinypool starts every worker from `entry/worker.js` beside the main bundle.
// In a compiled executable that is `/$bunfs/root/entry/worker.js`.
// So this file must stay at `src/entry/worker.ts` and be an entrypoint of the build.
import "../../node_modules/tinypool/dist/entry/worker.js";
export { default } from "../core/blocking-worker.ts";
