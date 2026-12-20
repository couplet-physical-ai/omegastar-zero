/**
 * What the room engine needs from its users beyond a store. It needs to know which thrown errors are a transaction's
 * own result (a domain error) rather than a bug. It also needs the fold of a replica it makes on the event loop
 * when the replica is small.
 * The blocking pool's room tasks (`fold`, `prescan`, `admit`, `record`) run under the `docs.` prefix: docs registers
 * them in `src/blocking-tasks.ts`, and they are pure Yjs work every room kind shares.
 */

import * as Y from "yjs";

import { OmzError } from "../../core/worker.ts";
import { type Replica, replicaDoc, stateVectorPairs } from "./ydoc.ts";

/** The module of `src/blocking-tasks.ts` whose tasks the rooms run in the blocking pool. */
export const POOL = "docs";

/** A replica folded into one update and its state vector, as the pool's `fold` answers it. */
export interface FoldedReplica {
  state: Uint8Array;
  sv: [number, number][];
}

/** [`FoldedReplica`] of `replica`, made here. */
export function foldReplica(replica: Replica): FoldedReplica {
  const doc = replicaDoc(replica);
  return { state: Y.encodeStateAsUpdate(doc), sv: stateVectorPairs(doc) };
}

const domainChecks: ((e: unknown) => boolean)[] = [];

/**
 * Counts errors that `check` accepts as domain errors too (a module whose transactions throw its own error types,
 * such as docs' document model errors).
 */
export function addDomainErrors(check: (e: unknown) => boolean): void {
  if (!domainChecks.includes(check)) {
    domainChecks.push(check);
  }
}

/**
 * Whether an error thrown inside a room transaction's `f` is the transaction's result: an `OmzError`, or an error
 * a module added with [`addDomainErrors`]. The update `f` produced still lands and is stored; the error is rethrown
 * to the caller afterwards. Anything else thrown is a panic: the room is poisoned and reloads.
 */
export function isDomainError(e: unknown): boolean {
  return e instanceof OmzError || domainChecks.some((check) => check(e));
}
