// Feature "slash" (M2): "/" opens the insert menu (Confluence quick insert, Notion slash). Owner: the slash worker.
// The catalogue, its icons and the ranking load in their own chunk on first focus, so the editor chunk stays small.
import { Extension, type Editor, type Extensions } from "@tiptap/core";
import type { Feature, FeatureCtx } from "../types";
import { suggestExtension } from "../../suggest";
import { slashAllows, newTrack, trackerExtension } from "./allow";
import { recentStore, type RecentStore } from "./rank";
import "./slash.css";

export const SLASH_LABEL = "Insert a block";

type MenuModule = typeof import("./menu");
let menu: Promise<MenuModule> | null = null;
let loaded: MenuModule | null = null;

export const loadSlashMenu = (): Promise<MenuModule> => (menu ??= import("./menu").then((m) => (loaded = m)));

const Preload = Extension.create({
  name: "osSlashPreload",
  onFocus: () => void loadSlashMenu(),
});

/** The last result's note, kept with its query so a menu reopening never shows a stale one. */
interface Last {
  query: string;
  note: string | null;
  rows: number;
}

const noteFor = (last: Last, query: string) => (last.query === query ? last.note : null);

export function slashExtensions(ctx: Pick<FeatureCtx, "readOnly">, recent: RecentStore = recentStore()): Extensions {
  const track = newTrack();
  const matches = (q: string) => loaded?.anyMatch(q) ?? true;
  let last: Last = { query: "", note: null, rows: 0 };
  const items = async (query: string, editor: Editor) => {
    const r = (await loadSlashMenu()).slashResults(query, editor, recent);
    last = { query, note: r.note, rows: r.items.length };
    return r.items;
  };
  const footer = (query: string) => {
    const note = noteFor(last, query);
    return note && last.rows ? <span role="status">{note}</span> : undefined;
  };
  return [
    trackerExtension(track),
    Preload,
    suggestExtension({
      name: "slash",
      label: SLASH_LABEL,
      className: "os-slash-pop",
      char: "/",
      allowSpaces: true,
      items,
      empty: (query) => noteFor(last, query) ?? (query ? `No blocks match “${query}”` : undefined),
      footer,
      allow: (_editor, range) => !ctx.readOnly() && slashAllows(track, range, matches),
    }).extend({ priority: 1000 }),
  ];
}

export const feature: Feature = { name: "slash", extensions: (ctx) => slashExtensions(ctx) };
