// Reference labels use full Unicode case folding. Lowercase, then uppercase, to build keys with the same equality
// behavior as `unicase`.

/**
 * `UniCase::new(s)` as a map key: labels are equal exactly when their keys match. Lowercasing maps the Kelvin sign,
 * long s and similar letters to lowercase forms. Uppercasing joins final sigma with sigma and expands ß, ligatures
 * and composed Greek letters, matching full case folding.
 */
export function uniCaseKey(s: string): string {
  return s.toLowerCase().toUpperCase();
}

/** `unicase::eq`. */
export function eq(left: string, right: string): boolean {
  return uniCaseKey(left) === uniCaseKey(right);
}
