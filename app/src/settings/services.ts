/** One add-on of `services.catalog`. */
export interface CatalogEntry {
  id: string;
  name: string;
  summary: string;
  image: string;
  license: string;
  source: string;
  revision: string;
  installed: boolean;
}

/** The add-ons offered for install: the catalog's entries that are not installed yet. */
export function offered(items: readonly CatalogEntry[]): CatalogEntry[] {
  return items.filter((entry) => !entry.installed);
}

/** The body of `services.install`: a source (manifest URL or image), or a pasted manifest. */
export type InstallRequest = { body: { source: string } | { manifest: unknown } } | { error: string };

export function installBody(source: string, manifest: string): InstallRequest {
  const from = source.trim();
  const text = manifest.trim();
  if (from && text) return { error: "Give a URL or image, or paste a manifest, not both." };
  if (from) return { body: { source: from } };
  if (!text) return { error: "Give a manifest URL or image, or paste omz-module.json." };
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { error: "The manifest must be a JSON object." };
    return { body: { manifest: parsed } };
  } catch (failure) {
    return { error: `The manifest is not JSON: ${failure instanceof Error ? failure.message : String(failure)}` };
  }
}
