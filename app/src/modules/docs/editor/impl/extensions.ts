// The editor's extension list: schema nodes + marks, behaviour, and (when a Y.Doc is given) collaboration.
import { Extension, type AnyExtension, type Extensions } from "@tiptap/core";
import { Dropcursor, Gapcursor, TrailingNode, Placeholder, CharacterCount } from "@tiptap/extensions";
import Collaboration from "@tiptap/extension-collaboration";
import CollaborationCaret from "@tiptap/extension-collaboration-caret";
import type * as Y from "yjs";
import type { Awareness } from "y-protocols/awareness";
import { nodeExtensions } from "./nodes";
import { markExtensions } from "./marks";
import { BlockIds } from "./blockId";
import { Behaviour } from "./behaviour";
import { Paste } from "./paste";
import { caretElement, selectionAttrs } from "./carets";
import { CaretKeep } from "./caretKeep";
import { awarenessUser, saneAwareness, unwatchActivity, watchActivity } from "./presence";
import { claimRoomColor } from "./roomColor";
import { Multiplayer } from "./multiplayer";
import { holdAnchors } from "../anchors";
import type { DocUser } from "../types";

export interface BuildOptions {
  ydoc?: Y.Doc;
  field?: string;
  awareness?: Awareness;
  user?: DocUser;
  placeholder?: string;
  onInvalidContent?: (e: Error) => void;
  extra?: AnyExtension[];
}

export { awarenessUser };

/** Something held for the editor's lifetime: Tiptap may destroy an editor before its create event, so release
 * only what was taken. */
const forLifetime = (name: string, take: () => () => void) =>
  Extension.create<Record<string, never>, { release: (() => void) | null }>({
    name,
    addStorage: () => ({ release: null }),
    onCreate() {
      this.storage.release = take();
    },
    onDestroy() {
      this.storage.release?.();
      this.storage.release = null;
    },
  });
/** Peer labels, and the comment-anchor cache for this doc (released with the editor). */
const presenceActivity = (aw: Awareness) => forLifetime("osPresenceActivity", () => (watchActivity(aw), () => unwatchActivity(aw)));
const anchorCache = (frag: Y.XmlFragment) => forLifetime("osAnchorCache", () => holdAnchors(frag));
const roomColor = (aw: Awareness, id: string) => forLifetime("osRoomColor", () => claimRoomColor(aw, id));

function collab(o: BuildOptions): Extensions {
  if (!o.ydoc) return [];
  const out: Extensions = [
    Collaboration.configure({
      document: o.ydoc,
      field: o.field ?? "default",
      ySyncOptions: { onInvalidContent: (e: Error) => o.onInvalidContent?.(e) },
    }),
    CaretKeep,
    anchorCache(o.ydoc.getXmlFragment(o.field ?? "default")),
  ];
  if (o.awareness && o.user) {
    out.push(
      CollaborationCaret.configure({
        provider: { awareness: saneAwareness(o.awareness, o.field ?? "default") },
        user: awarenessUser(o.user),
        render: caretElement,
        selectionRender: selectionAttrs,
      }),
      presenceActivity(o.awareness),
      roomColor(o.awareness, o.user.id),
      Multiplayer.configure({ awareness: saneAwareness(o.awareness) }),
    );
  }
  return out;
}

export function buildExtensions(o: BuildOptions = {}): Extensions {
  return [
    ...nodeExtensions(),
    ...markExtensions(),
    BlockIds,
    Behaviour,
    Paste,
    Dropcursor.configure({ width: 2, class: "os-dropcursor" }),
    Gapcursor,
    TrailingNode.configure({ node: "paragraph", notAfter: ["paragraph"] }),
    CharacterCount,
    Placeholder.configure({
      showOnlyWhenEditable: true,
      showOnlyCurrent: true,
      includeChildren: false,
      placeholder: ({ editor, node }) => (node.type.name === "paragraph" && editor.state.doc.childCount === 1 ? (o.placeholder ?? "Type / to insert anything, or just start writing") : ""),
    }),
    ...collab(o),
    ...(o.extra ?? []),
  ];
}
