// Feature "recover": puts back this client's typing that a concurrent move or Turn into displaced, and shows
// what it could not place (the block is gone) in a notice with Copy and Dismiss. Nothing typed is lost silently.
import { Suspense, lazy, useSyncExternalStore } from "react";
import { Extension } from "@tiptap/core";
import type { Feature, FeatureCtx, OverlayProps } from "../types";
import { recoverPlugin } from "./plugin";
import { RecoverStore, storeOf, type Unplaced } from "./store";
import { keptKey } from "./kept";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    osRecover: {
      /** The server holds everything this client sent so far: typing older than a few seconds stops being tracked. */
      osMarkSaved: () => ReturnType;
    };
  }
}

const FOCUS_KEY = "Mod-Alt-n";
const EMPTY: readonly Unplaced[] = [];
const noop = () => () => {};
const Notice = lazy(() => import("./Notice").then((m) => ({ default: m.RecoverNotice })));

const recoverExtension = (ctx: FeatureCtx) =>
  Extension.create<Record<string, never>, { store: RecoverStore; unbind: () => void }>({
    name: "osRecover",
    addStorage: () => ({ store: new RecoverStore(), unbind: () => {} }),
    onCreate() {
      this.storage.unbind = this.storage.store.bind(keptKey(ctx.user.id, ctx.pageId));
    },
    onDestroy() {
      this.storage.unbind();
    },
    addProseMirrorPlugins() {
      return [recoverPlugin({ readOnly: ctx.readOnly, store: this.storage.store, now: Date.now })];
    },
    addCommands() {
      return {
        osMarkSaved: () => () => {
          this.storage.store.markSaved();
          return true;
        },
      };
    },
    addKeyboardShortcuts() {
      return { [FOCUS_KEY]: () => this.storage.store.focus() };
    },
  });

function RecoverOverlay({ editor }: OverlayProps) {
  const store = storeOf(editor);
  const items = useSyncExternalStore(store?.subscribe ?? noop, store?.get ?? (() => EMPTY));
  if (!store || !items.length) return null;
  return (
    <Suspense fallback={null}>
      <Notice editor={editor} store={store} items={items} />
    </Suspense>
  );
}

export const feature: Feature = {
  name: "recover",
  extensions: (ctx) => [recoverExtension(ctx)],
  Overlay: RecoverOverlay,
};
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
