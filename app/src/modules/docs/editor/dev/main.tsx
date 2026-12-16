// Dev-only harness: two windows on the same room edit one doc through dev/server.mjs. Never shipped.
import { StrictMode, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import * as Y from "yjs";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { DocEditor, DocStatic, yFragmentToJSON, type CommentSelection, type DocEditorApi, type DocServices, type InlineThread, type OutlineItem, type PageWidth } from "../index";
import { pmSchema } from "../../schema/pm";
import every from "../../../../../../contract/docs/schema/fixtures/every-node.json";
import { DevProvider } from "./provider";
import { bigDoc } from "./bigDoc";
import { embedsDoc } from "./embedsDoc";
import { installLatencyProbe } from "./latency";
import "../../../../styles.css";
import "./harness.css";

installLatencyProbe();
const q = new URLSearchParams(location.search);
const SERVER = q.get("server") || "127.0.0.1:5379";
const ROOM = q.get("room") || "harness";
// Real-server run: ?stack=<email>&page=<id> speaks to the integration stack's live socket as that person
// (through the preview's /stack proxy, which holds the key), instead of dev/server.mjs.
const STACK = q.get("stack");
const PAGE = q.get("page");
type Me = { person?: { id: string; name?: string } | null; agent?: { id: string } | null };
// The stack keeps only awareness states whose user.id is the socket's own person (no presence spoofing).
const ME: Me | null = STACK ? await fetch(`/stack/${encodeURIComponent(STACK)}/api/v1/docs/me`).then((r) => r.json() as Promise<Me>) : null;
const SOCKET = STACK && PAGE ? `ws://${location.host}/stack/${encodeURIComponent(STACK)}/api/v1/docs/pages/${PAGE}/live` : `ws://${SERVER}/${encodeURIComponent(ROOM)}`;
const COLORS = ["#ff6363", "#57c1ff", "#59d499", "#ffc533", "#9d7bff", "#ff6fb5", "#ff8a4c"];
const NAMES = ["Ada Lovelace", "Grace Hopper", "Alan Turing", "Katherine Johnson", "Linus Torvalds", "Margaret Hamilton"];
const n = Math.floor(Math.random() * NAMES.length);
const USER = {
  id: ME?.person?.id ?? ME?.agent?.id ?? (q.get("id") || `dev-${n}`),
  name: q.get("name") || NAMES[n]!,
  email: STACK || `${(q.get("name") || NAMES[n])!.toLowerCase().replace(/\s+/g, ".")}@example.com`,
  color: COLORS[n % COLORS.length]!,
};
const PAGES = [
  { id: "019a8f2e-7c1d-7a3b-9c2e-0123456789ab", title: "Docs launch plan", space: "ENG", icon: "🚀" },
  { id: "019a8f2e-7c1d-7a3b-9c2e-00000000aaaa", title: "Site commissioning checklist", space: "OPS", icon: null },
  { id: "019a8f2e-7c1d-7a3b-9c2e-00000000bbbb", title: "Thermal storage design notes", space: "RND", icon: "🔥" },
];
const PEOPLE = NAMES.map((name, i) => ({ id: `dev-${i}`, name, email: `${name.toLowerCase().replace(/\s+/g, ".")}@example.com` }));

const http = `http://${SERVER}`;
const services: DocServices = {
  async upload(file, onProgress) {
    onProgress?.(0.1);
    const res = await fetch(`${http}/upload`, { method: "POST", headers: { "content-type": file.type || "application/octet-stream", "x-filename": file.name }, body: file });
    const j = (await res.json()) as { id: string; size: number; name: string };
    onProgress?.(1);
    return { attachmentId: j.id, blobId: j.id, url: `${http}/files/${j.id}`, name: file.name, size: file.size, mime: file.type };
  },
  async unfurl(url) {
    await new Promise((r) => setTimeout(r, 150));
    const host = new URL(url).hostname.replace(/^www\./, "");
    const favicon = `https://${host}/favicon.ico`;
    const v = host === "youtube.com" ? new URL(url).searchParams.get("v") : null;
    const solid = q.get("thumb");
    const image = v ? (solid ? `https://thumb.test/${solid}.png` : `https://i.ytimg.com/vi/${v}/hqdefault.jpg`) : undefined;
    const long = url.includes("long-title") ? url : null;
    return { title: long ?? `${host[0]!.toUpperCase()}${host.slice(1)}: a preview title for this link`, description: "Mock unfurl from the dev harness. The real one comes from GET /api/v1/docs/unfurl.", site: host, favicon, image };
  },
  async searchPages(qs) {
    return PAGES.filter((p) => p.title.toLowerCase().includes(qs.toLowerCase()));
  },
  async searchPeople(qs) {
    return PEOPLE.filter((p) => p.name.toLowerCase().includes(qs.toLowerCase()));
  },
  async resolvePage(id) {
    await new Promise((r) => setTimeout(r, 80));
    const p = PAGES.find((x) => x.id === id);
    return p ? { title: p.title, space: p.space, icon: p.icon } : { noAccess: true as const };
  },
  openPage: (id, anchor) => console.info("openPage", id, anchor),
  openLink: (url) => window.open(url, "_blank", "noopener,noreferrer"),
  linkToBlock: (id) => `${location.origin}${location.pathname}?room=${ROOM}#b-${id}`,
  fileUrl: (ref) => (ref.attachmentId ? `${http}/files/${ref.attachmentId}` : ref.src ? `/proxy?u=${encodeURIComponent(ref.src)}` : null),
  requestAccess: (id) => console.info("requestAccess", id),
  async getPage(id) {
    const p = PAGES.find((x) => x.id === id);
    return p ? { title: p.title, doc: every } : { noAccess: true as const };
  },
  async childPages() {
    return PAGES.map((p) => ({ id: p.id, title: p.title, icon: p.icon }));
  },
  async searchEntities(qs) {
    return [{ kind: "procurement.order", id: "PO-1042", title: `PO-1042 ${qs}`, subtitle: "Purchase order" }];
  },
  async resolveEntity(kind, id) {
    return { title: `${id}`, subtitle: kind };
  },
  openEntity: (kind, id) => console.info("openEntity", kind, id),
};

function useProvider(doc: Y.Doc) {
  const provider = useMemo(() => new DevProvider(SOCKET, doc), [doc]);
  Object.assign(window, { __hxProvider: provider, __hxY: Y });
  useEffect(() => () => provider.destroy(), [provider]);
  const status = useSyncExternalStore((fn) => provider.on(fn), () => `${provider.status}:${provider.synced}`);
  return { provider, status: status.split(":")[0], synced: status.endsWith("true") };
}

function seed(doc: Y.Doc) {
  const frag = doc.getXmlFragment("default");
  if (frag.length) return;
  const json = q.has("blocks") ? bigDoc(Infinity, Number(q.get("blocks"))) : q.has("big") ? bigDoc(Number(q.get("big")) || 200) : q.get("seed") === "embeds" ? embedsDoc() : every;
  doc.transact(() => prosemirrorJSONToYXmlFragment(pmSchema(), json, frag));
}

function Harness() {
  const doc = useMemo(() => new Y.Doc(), []);
  const { provider, status, synced } = useProvider(doc);
  const [theme, setTheme] = useState(document.documentElement.dataset.theme ?? "dark");
  const [width, setWidth] = useState<PageWidth>((q.get("width") as PageWidth) || "narrow");
  const [readOnly, setReadOnly] = useState(q.get("ro") === "1");
  const [visible, setVisible] = useState(true);
  const [preview, setPreview] = useState(false);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [api, setApi] = useState<DocEditorApi | null>(null);
  const [threads, setThreads] = useState<InlineThread[]>([]);
  const [lock, setLock] = useState<string | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const takeComments = q.get("comment") !== "0";
  const onComment = (s: CommentSelection) => {
    const id = `t${threads.length + 1}`;
    setThreads((t) => [...t, { id, anchor: s.anchor, resolved: false }]);
    setActive(id);
  };
  useEffect(() => {
    if (synced && !STACK && (q.has("seed") || q.has("big") || q.has("blocks"))) seed(doc);
  }, [synced, doc]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  return (
    <div className="hx">
      <header className="hx-bar">
        <strong>Docs editor harness</strong>
        <span className={`hx-dot hx-${status}`} aria-hidden="true" />
        <span className="hx-muted">{status}{synced ? " · synced" : ""} · room {ROOM} · {USER.name}</span>
        {lock ? <span className="hx-muted" role="status">Read-only: this page holds content this version cannot show ({lock})</span> : null}
        <span className="hx-spacer" />
        <button type="button" onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>{theme === "dark" ? "Light" : "Dark"}</button>
        <select value={width} onChange={(e) => setWidth(e.target.value as PageWidth)} aria-label="Width">
          <option value="narrow">Narrow</option>
          <option value="wide">Wide</option>
          <option value="full">Full</option>
        </select>
        <label><input type="checkbox" checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} /> Read-only</label>
        <label><input type="checkbox" checked={visible} onChange={(e) => setVisible(e.target.checked)} /> Visible</label>
        <label><input type="checkbox" checked={preview} onChange={(e) => setPreview(e.target.checked)} /> Static</label>
        <span className="hx-muted">{threads.length} comments{active ? ` · ${active}` : ""}</span>
        <button type="button" onClick={() => api && console.info(api.wordCount(), api.getSelection())}>Log</button>
      </header>
      <div className="hx-main">
        <aside className="hx-outline" aria-label="Outline">
          {outline.map((h) => (
            <button key={h.id} type="button" style={{ paddingLeft: `${(h.level - 1) * 12 + 8}px` }} onClick={() => api?.scrollToBlock(h.id, { flash: true })}>
              {h.text || "Untitled"}
            </button>
          ))}
        </aside>
        <main className="hx-page" id="hx-page">
          {preview ? (
            <DocStatic doc={yFragmentToJSON(doc.getXmlFragment("default"))} width={width} services={services} pageId="harness" />
          ) : (
            <DocEditor
              onSchemaMismatch={(_e, info) => setLock([...info.nodes, ...info.marks].join(", ") + ` · ${info.count}`)}
              onSchemaRecovered={() => setLock(null)}
              ydoc={doc}
              awareness={provider.awareness}
              pageId="harness"
              readOnly={readOnly}
              visible={visible}
              synced={synced}
              user={USER}
              width={width}
              initial={null}
              services={services}
              onReady={setApi}
              onOutline={setOutline}
              onUploadsPending={(count) => console.info("uploads pending", count)}
              comments={threads}
              activeThread={active}
              onCommentClick={setActive}
              onCommentSelection={takeComments ? onComment : undefined}
            />
          )}
        </main>
      </div>
    </div>
  );
}

const root = createRoot(document.getElementById("root")!);
root.render(q.get("strict") === "1" ? <StrictMode><Harness /></StrictMode> : <Harness />);
