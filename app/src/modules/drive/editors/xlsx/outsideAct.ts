// For tests: waits for what React renders on its own scheduler, as waitFor does.
// Inside act, React holds the updates a timer task makes until act ends, so a wait there would never end.
import { act } from "react";

type ActEnvironment = { IS_REACT_ACT_ENVIRONMENT?: boolean };

/** Waits for `promise` outside act, then lets React finish what it started meanwhile. */
export async function outsideAct<T>(promise: Promise<T>): Promise<T> {
  const env = globalThis as ActEnvironment;
  const was = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = false;
  let value: T;
  try {
    value = await promise;
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = was;
  }
  await act(async () => undefined);
  return value;
}
