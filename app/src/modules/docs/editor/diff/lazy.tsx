// DocDiff for the light static entry: the diff code loads on first use (history compare is never first paint).
import { lazy, Suspense } from "react";
import type { DocDiffProps } from "./DocDiff";

const Impl = lazy(() => import("./DocDiff").then((m) => ({ default: m.DocDiff })));

export function DocDiff(props: DocDiffProps) {
  return (
    <Suspense fallback={<div className="os-doc os-diff" aria-busy="true" />}>
      <Impl {...props} />
    </Suspense>
  );
}
