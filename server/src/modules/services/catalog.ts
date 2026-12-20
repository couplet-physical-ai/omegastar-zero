//! Add-on modules the server offers by id. None is installed until an admin installs it.
//! `services.install` takes a catalog id as its `source`: `omzero modules install procure` needs no image reference.
//!

/** One add-on of the catalog. */
export interface Addon {
  /** The module id it installs as. */
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  /** An image reference with `/omz-module.json` inside. */
  readonly image: string;
  /** SPDX licence expression. */
  readonly license: string;
  /** The project the image is built from. */
  readonly source: string;
  /** The commit of `source` the image is built from. */
  readonly revision: string;
}

/** Every add-on the server offers. */
export const ADDONS: readonly Addon[] = [
  {
    id: "procure",
    name: "Procurement",
    summary: "Purchase requests, approvals, purchase orders, vendors and invoices",
    image: "ghcr.io/couplet-physical-ai/omz-procure:0.2.4",
    license: "Apache-2.0",
    source: "openprocure",
    revision: "3fe9787b3fc8e968ea3e69430a6c44b44b26d29d",
  },
];

/** An add-on as `services.catalog` lists it (wire keys and order as serde wrote them). */
export interface CatalogEntry {
  /** The module id; install it with this as `source`. */
  id: string;
  name: string;
  summary: string;
  image: string;
  license: string;
  /** The project the image is built from. */
  source: string;
  /** The commit of `source` the image is built from. */
  revision: string;
  installed: boolean;
}

/** The add-ons, each marked installed when `installed` holds its id. */
export function entries(installed: readonly string[]): CatalogEntry[] {
  return ADDONS.map((addon) => ({
    id: addon.id,
    name: addon.name,
    summary: addon.summary,
    image: addon.image,
    license: addon.license,
    source: addon.source,
    revision: addon.revision,
    installed: installed.some((id) => id === addon.id),
  }));
}

/** The image of the add-on `source` names, else `source` itself. */
export function image(source: string): string {
  return ADDONS.find((addon) => addon.id === source)?.image ?? source;
}

/** `image.rsplit_once(':')`'s name part, or the whole reference. */
function repository(reference: string): string {
  const colon = reference.lastIndexOf(":");
  return colon < 0 ? reference : reference.slice(0, colon);
}

/**
 * The image an add-on pinned at `installed` moves to.
 * That is the catalog's pin when `installed` is an older tag of the same image, else `null`.
 */
export function newerPin(installed: string): string | null {
  return (
    ADDONS.find((addon) => repository(addon.image) === repository(installed) && addon.image !== installed)?.image ??
    null
  );
}
