//! Add-on modules the server offers by id. None is installed until an admin installs it.
//! `services.install` takes a catalog id as its `source`: `omzero modules install procure` needs no image reference.
//!

import semver from "semver";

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
    image: "ghcr.io/couplet-physical-ai/omz-procure:0.2.5",
    license: "Apache-2.0",
    source: "openprocure",
    revision: "86ade856080de604d18b992a53b6601308aa27a8",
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

/** `image.rsplit_once(':')`: the name part and the tag, or the whole reference and no tag. */
function split(reference: string): [string, string | null] {
  const colon = reference.lastIndexOf(":");
  return colon < 0 ? [reference, null] : [reference.slice(0, colon), reference.slice(colon + 1)];
}

/**
 * The image an add-on pinned at `installed` moves to.
 * That is the catalog's pin when `installed` is an older version of the same image, else `null`.
 * A pin only moves an add-on forward. One at a newer tag stays, as after the server went back to an older release.
 * So does one whose tag is no version, such as an untagged reference.
 */
export function newerPin(installed: string): string | null {
  const [name, tag] = split(installed);
  const addon = ADDONS.find((candidate) => split(candidate.image)[0] === name);
  if (addon === undefined || tag === null) return null;
  const at = semver.parse(tag);
  const pinned = semver.parse(split(addon.image)[1]);
  return at !== null && pinned !== null && semver.gt(pinned, at) ? addon.image : null;
}
