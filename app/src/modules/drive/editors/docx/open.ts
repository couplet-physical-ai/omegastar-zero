// A .docx read the way Folio's own loader reads a `documentBuffer` (DocumentLoaderManager.loadBuffer). The editor
// reads it while the room syncs and hands the result to Folio once it joins, so Folio does not read it again.
import { CANONICAL_DOCX_PARSE_OPTIONS, openOwnedCanonicalDocx } from "@stll/folio-core/docx/canonicalSessionInput";
import type { Document } from "@stll/folio-core/types/document";

/**
 * The document in `bytes`, or null when it does not open.
 * Folio then reads the bytes itself and reports why, as it always did.
 */
export async function openDocx(bytes: Uint8Array): Promise<Document | null> {
  try {
    // Folio may take a buffer over: the frame's copy stays untouched.
    const result = await openOwnedCanonicalDocx(bytes.slice(), CANONICAL_DOCX_PARSE_OPTIONS);
    return result.isOk() ? result.value.document : null;
  } catch {
    return null;
  }
}
