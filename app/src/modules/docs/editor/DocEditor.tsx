// The editor entry docs-app mounts: paints DocStatic at once, loads the Tiptap chunk, and swaps to the live editor
// once the Y.Doc is synced and the editor has painted underneath (identical DOM, so no layout shift).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { DocStatic } from "./DocStatic";
import { yFragmentToJSON } from "../schema/yjson";
import { useLiveDoc } from "./liveDoc";
import { changesOnly } from "./anchorReport";
import type { AnchorsResolved, DocEditorProps, SchemaMismatchInfo, StaticPaint } from "./types";
import type { ImplProps } from "./impl/DocEditorImpl";
import type { ProblemCache } from "./impl/schemaCheck";

type Chunk = typeof import("./impl/DocEditorImpl");
let chunk: Promise<Chunk> | null = null;
let mod: Chunk | null = null;

/** Starts loading the editor chunk (on hover/intent); the promise resolves to the implementation. */
export function preloadDocEditor(): Promise<unknown> {
  chunk ??= import("./impl/DocEditorImpl").then((m) => (mod = m));
  return chunk;
}

function useImpl(): ComponentType<ImplProps> | null {
  const [impl, setImpl] = useState<ComponentType<ImplProps> | null>(() => mod?.default ?? null);
  useEffect(() => {
    if (impl) return;
    let live = true;
    void preloadDocEditor().then(() => live && setImpl(() => mod!.default));
    return () => {
      live = false;
    };
  }, [impl]);
  return impl;
}

const same = (a: SchemaMismatchInfo, b: SchemaMismatchInfo) => a.count === b.count && `${a.nodes}|${a.marks}` === `${b.nodes}|${b.marks}`;

/** While the content does not fit the schema: the page from the live Y.Doc, statically; back to live when it fits. */
function useSchemaLock(props: DocEditorProps, field: string, onLock: () => void) {
  const [info, setInfo] = useState<SchemaMismatchInfo | null>(null);
  const [gen, setGen] = useState(0);
  const host = useRef(props);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  host.current = props;
  const current = useRef<SchemaMismatchInfo | null>(null);
  const frag = props.ydoc.getXmlFragment(field);
  const report = useCallback((e: Error, next: SchemaMismatchInfo) => {
    if (current.current && same(current.current, next)) return;
    current.current = next;
    setInfo(next);
    host.current.onSchemaMismatch?.(e, next);
  }, []);
  const tallies = useRef<ProblemCache>(new WeakMap());
  const lock = useCallback(
    (e: Error, next: SchemaMismatchInfo) => queueMicrotask(() => ((tallies.current = new WeakMap()), onLock(), report(e, next))),
    [onLock, report],
  );
  const recheck = useCallback((changed: object[]) => {
    changed.forEach((b) => tallies.current.delete(b));
    const next = mod?.fragmentProblem(frag, tallies.current);
    if (next === undefined) return;
    if (next) return report(new Error("Shared content does not fit the schema"), next);
    current.current = null;
    setInfo(null);
    setGen((g) => g + 1);
    host.current.onSchemaRecovered?.();
  }, [frag, report]);
  const doc = useLiveDoc(frag, !!info, recheck);
  return { info, gen, lock, doc };
}

/** Whether the host reserves its own toolbar slot, and the element the toolbar mounts in (null: no toolbar). */
function toolbarPlace(props: DocEditorProps, locked: boolean, ownSlot: HTMLElement | null) {
  if (props.toolbar === false) return { reserve: false, el: null };
  return { reserve: !props.readOnly && !locked && props.toolbarSlot === undefined, el: props.toolbarSlot ?? ownSlot };
}

/** The live editor once its chunk is in, the Y.Doc synced and the content fits; static until it has painted. */
function useLiveSwap(props: DocEditorProps, field: string) {
  const Impl = useImpl();
  const [painted, setPainted] = useState(false);
  // Once the live editor was on screen, a later static copy shows the Y.Doc.
  const [wasLive, setWasLive] = useState(false);
  const unpaint = useCallback(() => setPainted(false), []);
  const onPainted = useCallback(() => (setPainted(true), setWasLive(true)), []);
  const schema = useSchemaLock(props, field, unpaint);
  const live = !!Impl && props.synced && !schema.info;
  return { Live: live ? Impl : null, painted, onPainted, wasLive, schema, showStatic: !live || !painted };
}

/** What DocStatic paints. While the content is locked, the live content.
 *  Otherwise the page JSON, which stands for the room's content until the editor paints.
 *  The synced Y.Doc is converted only when that JSON is behind the room, missing, or older than a shown editor.
 *  Behind means a read with a newer content_rev came in after the sync. */
function useStaticDoc(props: DocEditorProps, field: string, show: boolean, wasLive: boolean, schema: ReturnType<typeof useSchemaLock>) {
  const fromRoom = !!props.initialStale || props.initial == null || wasLive;
  const staticDoc = useMemo(() => {
    if (!show) return null;
    const frag = props.ydoc.getXmlFragment(field);
    return fromRoom && props.synced && frag.length ? yFragmentToJSON(frag) : props.initial;
  // oxlint-disable-next-line react/memo-dependencies, react-hooks/exhaustive-deps -- listed on purpose to re-run when they change
  }, [show, fromRoom, schema.info, props.ydoc, props.synced, props.initial, field]);
  return (schema.info && schema.doc) || staticDoc;
}

/** A host that paints the static copy (onStatic) hears each change of it before the browser paints. */
function useStaticReport(onStatic: DocEditorProps["onStatic"], show: boolean, doc: unknown, locked: Partial<StaticPaint>) {
  const { highlights, threads, activeThread, onHighlightClick, onAnchorsResolved } = locked;
  useLayoutEffect(() => {
    onStatic?.(show ? { doc, highlights, threads, activeThread, onHighlightClick, onAnchorsResolved } : null);
  }, [onStatic, show, doc, highlights, threads, activeThread, onHighlightClick, onAnchorsResolved]);
}

/** One change-only report to the host across the live editor and the schema-locked static page. */
function useAnchorsResolved(props: DocEditorProps) {
  const host = useRef(props.onAnchorsResolved);
  // oxlint-disable-next-line react/refs -- keeps the latest value for callbacks
  host.current = props.onAnchorsResolved;
  // oxlint-disable-next-line react/memo-dependencies, react/refs -- made once; read inside a callback, not during render
  return useMemo(() => changesOnly((r) => host.current?.(r)), []);
}

/** While locked, DocStatic shows the live doc: the loaded chunk finds the comments (so the report goes on). */
function useLockedComments(props: DocEditorProps, field: string, schema: ReturnType<typeof useSchemaLock>, report: (r: AnchorsResolved) => void) {
  const threads = useMemo(() => props.comments?.map((t) => t.id), [props.comments]);
  const highlights = useMemo(
    () => (schema.info && mod ? mod.inlineHighlights(props.ydoc.getXmlFragment(field), props.comments ?? []) : undefined),
    // oxlint-disable-next-line react/memo-dependencies, react-hooks/exhaustive-deps -- listed on purpose to re-run when they change
    [schema.info, schema.doc, props.ydoc, props.comments, field],
  );
  return schema.info ? { highlights, threads, activeThread: props.activeThread, onHighlightClick: props.onCommentClick, onAnchorsResolved: report } : {};
}

const LIVE = { className: "os-doc-live" };
const PENDING = { className: "os-doc-live os-doc-pending", "aria-hidden": true };

export function DocEditor(props: DocEditorProps) {
  const field = props.field ?? "default";
  const [ownSlot, setOwnSlot] = useState<HTMLElement | null>(null);
  const { Live, painted, onPainted, wasLive, schema, showStatic } = useLiveSwap(props, field);
  const hosted = !!props.onStatic;
  const toolbar = toolbarPlace(props, !!schema.info, ownSlot);
  const doc = useStaticDoc(props, field, showStatic, wasLive, schema);
  const report = useAnchorsResolved(props);
  const locked = useLockedComments(props, field, schema, report);
  useStaticReport(props.onStatic, showStatic, doc, locked);
  const liveLayer = Live ? (
    <div {...(painted ? LIVE : PENDING)}>
      <Live key={`${field}:${schema.gen}`} {...props} onAnchorsResolved={report} onSchemaMismatch={schema.lock} toolbarEl={toolbar.el} onMounted={onPainted} />
    </div>
  ) : null;
  // The host's .os-doc-host holds its static copy and this live layer side by side.
  if (hosted) return liveLayer;
  return (
    <div className="os-doc-host">
      {toolbar.reserve ? <div className="os-toolbar-slot" ref={setOwnSlot} /> : null}
      {showStatic ? <DocStatic doc={doc} person={props.user.id} width={props.width} services={props.services} pageId={props.pageId} {...locked} /> : null}
      {liveLayer}
    </div>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
