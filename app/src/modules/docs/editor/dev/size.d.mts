// Types for size.mjs, for the test that runs its gate.

/** Builds each editor entry alone; true when every all-in graph is within its budget and free of forbidden modules. */
export function gate(log?: (line: string) => void): Promise<boolean>;
