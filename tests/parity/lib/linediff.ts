// Creates a unified diff of two texts with jsdiff's `diff`.
// Hunks follow GNU `diff -u` style.
// The output includes the standard "\ No newline at end of file" marker.

import { createTwoFilesPatch, FILE_HEADERS_ONLY } from "diff";

/** A unified diff of two texts ("" when equal), without a trailing newline. */
export function unifiedDiff(golden: string, actual: string, labels: { golden: string; actual: string }, context = 3): string {
  if (golden === actual) return "";
  return createTwoFilesPatch(labels.golden, labels.actual, golden, actual, undefined, undefined, { context, headerOptions: FILE_HEADERS_ONLY }).replace(/\n$/, "");
}
