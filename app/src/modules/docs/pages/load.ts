// Docs' views by kind, behind one import() from the page registry, so the Apps first load carries one tiny
// loader instead of six (each import() there drags its preload list into the first load).

import type { ComponentType } from "react";
import type { PageProps } from "../host/omega";

type Module = { default: ComponentType<PageProps> };

const VIEWS: Record<string, () => Promise<Module>> = {
  "docs.home": () => import("./home/DocsHomePage"),
  "docs.space": () => import("./space/DocsSpacePage"),
  "docs.page": () => import("./page/DocsPage"),
  "docs.search": () => import("./search/DocsSearchPage"),
  "docs.trash": () => import("./trash/DocsTrashPage"),
  "docs.templates": () => import("./templates/DocsTemplatesPage"),
};

export function loadView(kind: string): Promise<Module> {
  const load = Object.hasOwn(VIEWS, kind) ? VIEWS[kind] : undefined;
  return load ? load() : Promise.reject(new Error(`No Docs view ${kind}`));
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
