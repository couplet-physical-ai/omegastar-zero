// The starter NDA and MNDA that ship with OMZ: openly licensed third-party texts (CC BY 4.0).
//
// `starters/` holds each publisher file unmodified and a manifest per starter (kind, title, licence, attribution,
// source and sha256 of each file). It also holds the body HTML that `convert.ts` made from the publisher's editable file
// with mammoth. A PDF made from wording that came from a starter carries the attribution the licence asks for,
// and says so when the wording was changed (CC BY 4.0, section 3(a)(1)(B)).

import mutualManifest from "./starters/nda-mutual.json" with { type: "json" };
import mutualHtml from "./starters/nda-mutual.html" with { type: "text" };
import oneWayManifest from "./starters/nda-one-way.json" with { type: "json" };
import oneWayHtml from "./starters/nda-one-way.html" with { type: "text" };

/** `nda`: one-way, only the counterparty signs. `mnda`: mutual, both parties sign. */
export type NdaKind = "nda" | "mnda";

export const KINDS: readonly NdaKind[] = ["nda", "mnda"];

export function isKind(value: string): value is NdaKind {
  return value === "nda" || value === "mnda";
}

export interface StarterFile {
  name: string;
  /** `original`: the publisher's file as published. `editable`: the publisher's editable form the body came from. */
  role: string;
  url: string;
  sha256: string;
}

export interface Manifest {
  id: string;
  kind: string;
  title: string;
  work: string;
  publisher: string;
  license: string;
  license_url: string;
  attribution: string;
  attribution_links: { text: string; url: string }[];
  source_url: string;
  retrieved: string;
  files: StarterFile[];
  body: string;
  /** Blanks of the publisher's cover page that became fill-in fields. */
  fields: { text: string; field: string }[];
  /** The column headings of the publisher's signature table. */
  signatures: string[];
}

export interface Starter {
  manifest: Manifest;
  kind: NdaKind;
  /** The canonical body HTML. */
  html: string;
}

const STARTERS: readonly Starter[] = [
  { manifest: oneWayManifest, kind: "nda", html: oneWayHtml.trim() },
  { manifest: mutualManifest, kind: "mnda", html: mutualHtml.trim() },
];

export function starters(): readonly Starter[] {
  return STARTERS;
}

export function starterOf(kind: NdaKind): Starter {
  const found = STARTERS.find((s) => s.kind === kind);
  if (found === undefined) throw new Error(`no starter for ${kind}`);
  return found;
}

export function starterById(id: string | null): Starter | null {
  if (id === null) return null;
  return STARTERS.find((s) => s.manifest.id === id) ?? null;
}

/** The words a PDF adds when the wording differs from its starter. */
export const MODIFIED_NOTE = "This document was changed from the original.";

/** A run of footer text, with the address it links to. */
export interface Run {
  text: string;
  link: string | null;
}

/** The attribution line, split so each linked phrase is its own run. */
export function attributionRuns(manifest: Manifest, modified: boolean): Run[] {
  const runs: Run[] = [];
  let rest = manifest.attribution;
  while (rest !== "") {
    let first: { at: number; text: string; url: string } | null = null;
    for (const link of manifest.attribution_links) {
      const at = rest.indexOf(link.text);
      if (at >= 0 && (first === null || at < first.at)) first = { at, text: link.text, url: link.url };
    }
    if (first === null) {
      runs.push({ text: rest, link: null });
      break;
    }
    if (first.at > 0) runs.push({ text: rest.slice(0, first.at), link: null });
    runs.push({ text: first.text, link: first.url });
    rest = rest.slice(first.at + first.text.length);
  }
  if (modified) runs.push({ text: ` ${MODIFIED_NOTE}`, link: null });
  return runs;
}

/** The attribution as one line of text. */
export function attributionText(manifest: Manifest, modified: boolean): string {
  return attributionRuns(manifest, modified)
    .map((run) => run.text)
    .join("");
}
