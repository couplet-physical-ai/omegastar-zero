// Config API specs as the views and forms read them: fetched once per slug per window.
import { useCallback } from "react";

import { getApi } from "./api";
import type { ApiSpec } from "./types";
import { useAsync } from "./useAsync";

const specs = new Map<string, Promise<ApiSpec>>();

/** A config API's spec, fetched once per slug per window. */
export function loadSpec(slug: string): Promise<ApiSpec> {
  let p = specs.get(slug);
  if (!p) {
    p = getApi(slug).then((d) => d.spec);
    p.catch(() => specs.delete(slug));
    specs.set(slug, p);
  }
  return p;
}

/** Forgets cached specs, after the builder saved one. */
export const forgetSpecs = (): void => specs.clear();

export function useApiSpec(slug: string | undefined) {
  const load = useCallback(() => loadSpec(slug ?? ""), [slug]);
  return useAsync(slug ? `spec:${slug}` : null, load);
}
