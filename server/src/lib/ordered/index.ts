// Concurrent calls that answer as the plain loop they replace did.
// The results come back in the order of the inputs, whatever order the calls finish in.
// When several calls fail, the error is the one the loop would have hit first.

type Outcome<R> = { ok: true; value: R } | { ok: false; error: unknown };

/**
 * Runs `work` on every item, at most `limit` at a time, starting them in the items' order.
 * It answers the results in that order.
 * When calls fail, it throws the error of the first item that failed in that order.
 * After a failure no new item starts, because a loop would not have reached the items after it.
 * It settles as soon as the answer is known, so a slow call after a failed one does not hold it up.
 */
export function mapInOrder<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const { promise, resolve, reject } = Promise.withResolvers<R[]>();
  const outcomes: Array<Outcome<R> | undefined> = Array.from({ length: items.length });
  let next = 0;
  let decided = 0;
  let stopped = false;
  const decide = (): void => {
    while (decided < items.length) {
      const outcome = outcomes[decided];
      if (outcome === undefined) return;
      if (!outcome.ok) {
        reject(outcome.error);
        return;
      }
      decided += 1;
    }
    resolve(outcomes.map((outcome) => (outcome as { value: R }).value));
  };
  const lane = async (): Promise<void> => {
    while (!stopped && next < items.length) {
      const index = next;
      next += 1;
      try {
        outcomes[index] = { ok: true, value: await work(items[index] as T, index) };
      } catch (error) {
        outcomes[index] = { ok: false, error };
        stopped = true;
      }
      decide();
    }
  };
  if (items.length === 0) resolve([]);
  const lanes = Math.min(Math.max(1, Math.floor(limit)), items.length);
  for (let n = 0; n < lanes; n += 1) void lane();
  return promise;
}

/**
 * Marks `call` as handled and answers it unchanged.
 * A call started early can then be awaited later, where the serial code awaited it, so the first error stays the same.
 * Its failure still reaches whoever awaits it.
 */
export function started<T>(call: Promise<T>): Promise<T> {
  call.catch(() => undefined);
  return call;
}

/**
 * Waits for calls that already run at once and answers their results in order.
 * When calls fail, it throws the error of the first one in that order, as awaiting them one by one would.
 * Every call's failure counts as handled, so a later failure never surfaces as an unhandled rejection.
 */
export async function allInOrder<T extends readonly unknown[]>(
  calls: readonly [...{ [K in keyof T]: Promise<T[K]> }],
): Promise<T> {
  for (const call of calls) call.catch(() => undefined);
  const out: unknown[] = [];
  for (const call of calls) out.push(await call);
  return out as unknown as T;
}
