// Feature "format" (M2): fixed toolbar, selection bubble, link card + form + smart links, colours, alignment,
// indent, the Mod-K rule and shortcut tooltips. See impl/features/README.md for ownership.
import { lazy, Suspense } from "react";
import type { Feature, OverlayProps } from "../types";
import { formatExtension } from "./extension";

const load = () => import("./overlay");
const FormatOverlay = lazy(load);

function Overlay(props: OverlayProps) {
  if (!props.visible) return null;
  return (
    <Suspense fallback={null}>
      <FormatOverlay {...props} />
    </Suspense>
  );
}

export const feature: Feature = {
  name: "format",
  extensions: (ctx) => {
    void load();
    return [formatExtension(ctx)];
  },
  Overlay,
};
