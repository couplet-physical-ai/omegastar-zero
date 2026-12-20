// The page's action row, top right of the page column and always in view: Share, star, comments, the side panel,
// and "More" (links, watch, width, verify, move, copy, export, history, info, trash). Edit actions show only with
// edit access. Failures say so in one quiet line under the row.

import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { Lock, MessageSquare, MoreHorizontal, PanelRight, Star, UserPlus } from "lucide-react";
import { ConfirmDialog } from "../../../host/ui";
import type { PageRef } from "../../../host/omega";
import { asConnectError } from "../../../host/connect";
import { Menu, type MenuEntry, type MenuItem } from "../../../host/menus";
import { writeClipboard } from "../../../host/shell";
import { showLinkToast } from "../../../host/shell";
import { setStar, setWatch, trashPage, updatePage } from "../../../data/actions";
import { paths } from "../../../data/client";
import { cache } from "../../../data/store";
import { childrenOf, indexTree } from "../../../data/tree";
import { atLeast, type DocSpace, type Page, type PersonRef, type SpaceTree, type Width } from "../../../data/types";
import { useMe, useSpaces } from "../../../data/hooks";
import { docsShortLink, docsWebLink } from "../../../shell/links";
import { docsRef } from "../../../shell/nav";
import { railId, type RailTab } from "../rail/railState";
import { exportPage, type ExportFormat } from "./exportPage";
import { MoveCopyDialog, type MoveCopyMode } from "./MoveCopyDialog";
import { PopoverMark } from "../../../shell/ui";
import "./actions.css";

// "Save as template…" is rare: its dialog loads when asked for (off the page's paint path).
const CreateTemplate = lazy(() => import("../../templates/CreateTemplate").then((m) => ({ default: m.CreateTemplate })));

/** Where this person may put a template (as templateScopes): every space (super admin), and each space they admin. */
function useTemplateScopes(): { value: string; label: string }[] {
  const me = useMe();
  const spaces = useSpaces();
  const mine = (spaces.data?.items ?? []).filter((s: DocSpace) => s.my_level === "admin").map((s) => ({ value: s.key, label: `${s.name} only` }));
  return me.data?.super_admin ? [{ value: "", label: "Every space" }, ...mine] : mine;
}

export interface PageActionsProps {
  page: Page;
  me: PersonRef | null;
  rail: RailTab | null;
  setRail(t: RailTab | null): void;
  /** Opens the Share dialog. */
  onShare(): void;
  open(ref: PageRef): void;
  /** Open comment threads, shown on the Comments toggle. */
  commentCount?: number;
  /** Move… / Copy… call this when the page renders MoveCopyDialog itself; else the row shows its own. */
  onMoveCopy?(mode: MoveCopyMode): void;
  /** Opens the editor's find bar ("Find in page…"; phones have no Ctrl-F). */
  onFind?(): void;
}

const WIDTHS: [Width, string][] = [["narrow", "Narrow"], ["wide", "Wide"], ["full", "Full width"]];
const MENU_W = 240;

export function PageActions({ page, me, rail, setRail, onShare, open, commentCount, onMoveCopy, onFind }: PageActionsProps) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [dialog, setDialog] = useState<MoveCopyMode | null>(null);
  const [trashing, setTrashing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [templating, setTemplating] = useState(false);
  const scopes = useTemplateScopes();
  const more = useRef<HTMLButtonElement | null>(null);
  const lastTab = useRef<RailTab>("outline");
  useEffect(() => void (rail && (lastTab.current = rail)), [rail]);
  const attempt = (verb: string, p: Promise<unknown>) => {
    setNote(null);
    void p.catch((e) => setNote(`Couldn't ${verb}. ${asConnectError(e).hint || "Try again."}`));
  };
  const moveCopy = (m: MoveCopyMode) => (onMoveCopy ? onMoveCopy(m) : setDialog(m));
  const items = menuItems(page, {
    attempt, setRail, moveCopy, trash: () => setTrashing(true), template: scopes.length ? () => setTemplating(true) : undefined, find: onFind,
    export: (f) => {
      setNote(f === "pdf" ? "Preparing the PDF…" : null);
      void exportPage(page, f).then(
        (r) => (setNote(null), (r.cut || page.cut) && showLinkToast("Exported the readable part", "The page is larger than Docs reads whole, so the file stops where that part ends.")),
        () => setNote("Couldn't export the page. Try again."),
      );
    },
    verify: () => attempt(page.verified ? "remove the verification" : "mark it verified", updatePage(page.space_key, page.id, { verified: !page.verified }, me)),
  });
  const openMenu = () => {
    const r = more.current?.getBoundingClientRect();
    setMenu(r ? { x: r.right - MENU_W, y: r.bottom + 4 } : { x: 0, y: 0 });
  };
  const toggle = (t: RailTab) => setRail(rail === t ? null : t);
  const restricted = page.restricted || !!page.inherited_restriction;
  return (
    <div className="dx-actions" role="group" aria-label="Page actions">
      {note && <p className="dx-actions-note" role="status">{note}</p>}
      <button type="button" className="btn dx-share" onClick={onShare} title={restricted ? "Only some people can see this page" : undefined}>
        {restricted ? <Lock size={14} aria-hidden /> : <UserPlus size={14} aria-hidden />}
        Share
      </button>
      <ActionIcon label={page.starred ? "Remove from starred" : "Star this page"} pressed={page.starred} onClick={() => attempt(page.starred ? "unstar the page" : "star the page", setStar(page, !page.starred))}>
        <Star size={15} aria-hidden className={page.starred ? "dx-starred" : undefined} />
      </ActionIcon>
      <button
        type="button" className="btn ghost dx-comments-toggle" aria-pressed={rail === "comments"} aria-controls={rail ? railId(page.id) : undefined}
        aria-label={commentCount ? `Comments, ${commentCount} open` : "Comments"} title="Comments" onClick={() => toggle("comments")}
      >
        <MessageSquare size={15} aria-hidden />
        {!!commentCount && <span className="dx-count">{commentCount.toLocaleString("en-US")}</span>}
      </button>
      <button
        type="button" className="btn ghost icon" aria-expanded={!!rail} aria-controls={rail ? railId(page.id) : undefined}
        aria-label={rail ? "Close side panel" : "Open side panel"} title={rail ? "Close side panel" : "Outline, history and info"} onClick={() => setRail(rail ? null : lastTab.current)}
      >
        <PanelRight size={15} aria-hidden />
      </button>
      <button ref={more} type="button" className="btn ghost icon" aria-label="More actions" title="More actions" aria-haspopup="menu" aria-expanded={!!menu} onClick={() => (menu ? setMenu(null) : openMenu())}>
        <MoreHorizontal size={16} aria-hidden />
      </button>
      {menu && <Menu x={menu.x} y={menu.y} items={items} label="More actions" onClose={() => setMenu(null)} />}
      {dialog && <MoveCopyDialog page={page} mode={dialog} onClose={() => setDialog(null)} onDone={(ref) => (setDialog(null), open(ref))} />}
      <TrashConfirm page={page} openNow={trashing} onClose={() => setTrashing(false)} open={open} />
      {templating && (
        <Suspense fallback={null}>
          <CreateTemplate
            from={{ id: page.id, title: page.title, admin: page.my_level === "admin" }} scopes={scopes} initialScope={page.space_key} categories={[]} onClose={() => setTemplating(false)}
            onCreated={(t) => (setTemplating(false), showLinkToast("Saved as a template", `“${t.name}” is in Templates.`))}
          />
        </Suspense>
      )}
    </div>
  );
}

function ActionIcon({ label, pressed, onClick, children }: { label: string; pressed?: boolean; onClick(): void; children: ReactNode }) {
  return (
    <button type="button" className="btn ghost icon" aria-label={label} title={label} aria-pressed={pressed} onClick={onClick}>
      {children}
    </button>
  );
}

interface MenuDeps {
  attempt(verb: string, p: Promise<unknown>): void;
  setRail(t: RailTab | null): void;
  moveCopy(m: MoveCopyMode): void;
  trash(): void;
  export(f: ExportFormat): void;
  verify(): void;
  /** Set when this person may add templates somewhere (edit on the page is checked here). */
  template?(): void;
  /** Set when the page has an editor to search. */
  find?(): void;
}

/** "More actions": what this level allows, in the order people look for it. */
export function menuItems(page: Page, d: MenuDeps): MenuEntry[] {
  const edit = atLeast(page.my_level, "edit");
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const only = (on: boolean, ...xs: MenuEntry[]): MenuEntry[] => (on ? xs : []);
  const width: MenuItem = {
    label: "Page width",
    items: WIDTHS.map(([w, label]) => ({ label, icon: page.width === w ? "check" : undefined, run: () => w !== page.width && d.attempt("change the width", updatePage(page.space_key, page.id, { width: w })) })),
  };
  return [
    { label: "Copy link", icon: "link", run: () => void copy(docsWebLink(page.space_key, page.id)) },
    { label: "Copy short link", icon: "link", note: "Survives moves", run: () => void copy(docsShortLink(page.id)) },
    "sep",
    { label: page.watching ? "Stop watching" : "Watch", run: () => d.attempt(page.watching ? "stop watching" : "watch the page", watch(page)) },
    ...only(edit, width, { label: page.verified ? "Remove verification" : "Mark as verified", icon: page.verified ? undefined : "check", run: d.verify }),
    "sep",
    ...only(edit, { label: "Move…", icon: "move-right", run: () => d.moveCopy("move") }),
    { label: "Copy…", icon: "copy", ...tooLarge(page), run: () => d.moveCopy("copy") },
    { label: "Export", icon: "download", items: [{ label: "Markdown", run: () => d.export("markdown") }, { label: "HTML", run: () => d.export("html") }, { label: "PDF", note: "Print", run: () => d.export("pdf") }] },
    ...only(edit && !!d.template, { label: "Save as template…", ...tooLarge(page), run: () => d.template?.() }),
    "sep",
    ...only(!!d.find, { label: "Find in page…", icon: "search", run: () => d.find?.() }),
    { label: "Page history", icon: "rotate-ccw", run: () => d.setRail("history") },
    { label: "Page info", run: () => d.setRail("info") },
    ...only(edit, "sep", { label: "Move to trash", icon: "trash", danger: true, run: d.trash }),
  ];
}

/** Copy and Save as template on a cut page: offered but off, with why (the server would answer 409 docs_page_cut). */
const tooLarge = (page: Page): Partial<MenuItem> => (page.cut ? { disabled: true, note: "Page too large" } : {});

async function copy(link: string) {
  const ok = await writeClipboard(link);
  showLinkToast(ok ? "Link copied" : "Couldn't copy the link", link);
}

async function watch(page: Page) {
  await setWatch(page.id, !page.watching);
  showLinkToast(page.watching ? "Stopped watching" : "Watching this page", page.watching ? undefined : "You'll be notified when it changes.");
}

/** How many pages sit under `id` in the cached tree (null: the tree isn't loaded). */
export function pagesUnder(space: string, id: string): number | null {
  const tree = cache.peek<SpaceTree>(paths.tree(space));
  if (!tree) return null;
  const ix = indexTree(tree.nodes);
  let n = 0;
  // oxlint-disable-next-line eslint/no-unused-expressions -- an expression kept for its side effect, as in the Folio source
  for (const stack = [id]; stack.length; ) for (const k of childrenOf(ix, stack.pop()!)) (n++, stack.push(k.id));
  return n;
}

function trashWords(page: Page): string {
  const n = pagesUnder(page.space_key, page.id) ?? (page.child_count ? -1 : 0);
  const under = n === 0 ? "" : n < 0 ? "The pages under it go too. " : n === 1 ? "The page under it goes too. " : `The ${n.toLocaleString("en-US")} pages under it go too. `;
  return `${under}Someone with edit access can restore ${n ? "them" : "it"} from the trash.`;
}

function TrashConfirm({ page, openNow, onClose, open }: { page: Page; openNow: boolean; onClose(): void; open(ref: PageRef): void }) {
  const title = page.title || "Untitled";
  const go = () => {
    onClose();
    const done = trashPage(page.space_key, page.id);
    open(docsRef.space(page.space_key));
    void done.catch((e) => showLinkToast(`Couldn't move “${title}” to the trash`, asConnectError(e).hint || "Try again."));
  };
  return (
    <>
      {openNow && <PopoverMark />}
      <ConfirmDialog open={openNow} title={`Move “${title}” to the trash?`} message={trashWords(page)} confirmLabel="Move to trash" tone="danger" onConfirm={go} onCancel={onClose} />
    </>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
