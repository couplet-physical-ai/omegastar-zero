//! A worker of the blocking pool (see `blocking.ts`): runs the registered task each message names and posts the
//! result back. `build/compile.ts` passes this file to `bun build --compile` as an extra entrypoint, the only way a
//! compiled executable can start a Worker.

import { TASKS } from "../blocking-tasks.ts";
import { execute, type Reply, type Request, uncloneable } from "./blocking.ts";

declare const self: Worker;

function reply(message: Reply, transfer: Bun.Transferable[] = []): void {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker's postMessage has no origin
  self.postMessage(message, transfer);
}

self.addEventListener("message", async (event: MessageEvent<Request>) => {
  const { id, task, args } = event.data;
  const outcome = await execute(TASKS, task, args);
  if (!outcome.ok) {
    reply({ id, ok: false, error: outcome.error });
    return;
  }
  try {
    reply({ id, ok: true, value: outcome.value }, outcome.transfer);
  } catch (error) {
    reply({ id, ok: false, error: uncloneable(task, error) });
  }
});
