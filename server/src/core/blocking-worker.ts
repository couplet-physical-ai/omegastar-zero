//! Tinypool's worker calls the default export with each `Request` and posts a `Reply`.
//! `withTransfer` moves returned buffers to the caller.
//! Source builds load the task module from tinypool's worker entry in `node_modules`.
//! Compiled builds start `src/entry/worker.ts`, which re-exports the task module.

import { TASKS } from "../blocking-tasks.ts";
import { execute, moving, type Reply, type Request } from "./blocking.ts";

export default async function run({ task, args }: Request): Promise<unknown> {
  const outcome = await execute(TASKS, task, args);
  if (!outcome.ok) return { ok: false, error: outcome.error } satisfies Reply;
  return moving({ ok: true, value: outcome.value } satisfies Reply, outcome.transfer);
}
