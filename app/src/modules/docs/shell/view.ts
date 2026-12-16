// What every Docs view does on mount: name its tab, keep the event stream open, say where it is in the stage bar.

import { useEffect } from "react";
import type { PageProps } from "../host/omega";
import { setDocsTrail, type DocsCrumb } from "../host/shell";
import { useDocsEvents } from "../data/hooks";
import { rememberDocsSpace } from "./nav";

export function useDocsView(props: PageProps, o: { title: string; trail?: DocsCrumb[] | null; space?: string | null }) {
  useDocsEvents();
  const { setTitle, tab } = props;
  useEffect(() => {
    if (o.title) setTitle(o.title);
  }, [o.title, setTitle]);
  const trail = JSON.stringify(o.trail ?? []);
  useEffect(() => {
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
    setDocsTrail(tab.id, o.trail ?? []);
  }, [tab.id, trail]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => setDocsTrail(tab.id, null), [tab.id]);
  useEffect(() => {
    if (o.space && props.visible) rememberDocsSpace(o.space);
  }, [o.space, props.visible]);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
