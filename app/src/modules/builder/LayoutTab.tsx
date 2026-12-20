import { type CSSProperties, type DragEvent, useCallback, useMemo, useState } from "react";

import { ApiError } from "../../api/client";
import {
  describeAudience,
  emptyLayout,
  navAddress,
  pageAddress,
  pluginOverlays,
  resolve,
  spaceAddress,
  type ResolveOverlay,
} from "../../platform/layout";
import { refreshPlatform } from "../../platform/nav";
import { navigate } from "../../platform/PlatformRoutes";
import { deleteOverlay, layoutBase, layoutInputs, listOverlays, putOverlay } from "../../platform/api";
import {
  emptyAudience,
  type Audience,
  type Layout,
  type LayoutNode,
  type LayoutOp,
  type Overlay,
  type PluginInput,
} from "../../platform/types";
import { useAsync } from "../../platform/useAsync";
import {
  Button,
  EmptyState,
  FormDialog,
  FormStatus,
  formKey,
  IconButton,
  Menu,
  type MenuEntry,
  Select,
  Spinner,
  TextField,
  Toolbar,
  useForm,
  useToast,
} from "../../ui";
import { AudienceField, AudiencePicker } from "./AudiencePicker";
import { appendOp, describeOp } from "./ops";
import { NewPageDialog, PageEditor } from "./PageEditor";
import { routePath } from "./route";
import { overlaySlugProblem } from "./rules";
import { SettingCheck, SettingGroup } from "./settings";
import { slugify } from "./specEdit";

const errorText = (e: unknown) => (e instanceof ApiError ? [e.message, e.hint].filter(Boolean).join(" — ") : String(e));

export const ORG = "org";

const orgOverlay = (): Overlay => ({ slug: ORG, name: "Everyone", scope: "org", audience: { ...emptyAudience(), everyone: true }, priority: 0, enabled: true, locked: false, ops: [], revision: 0 });

/** Org first, then audience overlays by priority: the order the server resolves them in. */
export function ordered(overlays: readonly Overlay[]): Overlay[] {
  const org = overlays.find((o) => o.slug === ORG) ?? orgOverlay();
  const rest = overlays.filter((o) => o.slug !== ORG && o.scope !== "person").toSorted((a, b) => a.priority - b.priority || a.slug.localeCompare(b.slug));
  return [org, ...rest];
}

/**
 * What a person in `selected`'s audience sees: the base, the org overlay, then the selected one,
 * then the `plugins`' contributions after every overlay, as the live sidebar adds them.
 */
export function previewOverlays(
  all: readonly Overlay[],
  selected: string,
  plugins: readonly PluginInput[] = [],
): ResolveOverlay[] {
  const layers = ordered(all)
    .filter((o) => o.enabled && (o.slug === ORG || o.slug === selected))
    .map((o) => ({ overlay: o.slug, ops: o.ops, locked: o.locked }));
  return [...layers, ...pluginOverlays(plugins)];
}

/**
 * The addresses of the spaces, nav entries and pages that plugins add to `layout`:
 * those missing from `plain`, the same layout without plugins.
 * Plugins apply after every layer, so a layer's ops cannot reach them.
 */
export function pluginNodes(layout: Layout, plain: Layout): Set<string> {
  const out = new Set<string>();
  for (const space of layout.spaces) {
    const before = plain.spaces.find((s) => s.id === space.id);
    if (!before) out.add(spaceAddress(space.id));
    for (const nav of space.nav ?? []) {
      if (!before?.nav?.some((n) => n.id === nav.id)) out.add(navAddress(space.id, nav.id));
    }
  }
  for (const id of Object.keys(layout.pages)) {
    if (!Object.hasOwn(plain.pages, id)) out.add(pageAddress(id));
  }
  return out;
}

/** Keeps a read-only row's text in line with the rows that have a grip. */
const NO_GRIP: CSSProperties = { visibility: "hidden" };

const PLUGIN_TIP = "Added by a plugin. Layers cannot change it.";

interface Drag {
  kind: "space" | "nav";
  space: string;
  id: string;
}

const DRAG_TYPE = "application/x-omz-layout";

function readDrag(e: DragEvent): Drag | null {
  try {
    return JSON.parse(e.dataTransfer.getData(DRAG_TYPE)) as Drag;
  } catch {
    return null;
  }
}

const start = (d: Drag) => (e: DragEvent) => {
  e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(d));
  e.dataTransfer.effectAllowed = "move";
};

function PromptDialog({ prompt, onClose }: { prompt: Prompt; onClose: () => void }) {
  const form = useForm({
    formKey: formKey("builder", "layout", prompt.key),
    initial: { text: prompt.initial },
    rules: { text: { label: prompt.label, required: true, check: prompt.check ? (value) => prompt.check?.(String(value).trim()) : undefined } },
    onSubmit: (values: { text: string }) => prompt.run(values.text.trim()),
    onSuccess: onClose,
  });
  return (
    <FormDialog form={form} title={prompt.title} submit="OK" onClose={onClose}>
      <TextField name="text" label={prompt.label} autoFocus />
    </FormDialog>
  );
}

interface LayerValues {
  name: string;
  audience: Audience;
}

function AudienceDialog({ onCreate, onClose, taken }: { onCreate: (o: Overlay) => void; onClose: () => void; taken: string[] }) {
  const form = useForm({
    formKey: formKey("builder", "layout", "new-layer"),
    initial: { name: "", audience: { ...emptyAudience(), roles: ["member"] } },
    rules: { name: { label: "Name", required: true, check: (value) => overlaySlugProblem(slugify(String(value)), taken) } },
    onSubmit: ({ name, audience }: LayerValues) =>
      onCreate({ slug: slugify(name), name: name.trim(), scope: "audience", audience, priority: 10, enabled: true, locked: false, ops: [], revision: 0 }),
    onSuccess: onClose,
  });
  return (
    <FormDialog form={form} title="New audience layer" submit="Create" onClose={onClose} className="bd-stack">
      <TextField name="name" label="Name" autoFocus placeholder="Design team" />
      <AudienceField name="audience" label="Who it applies to" />
    </FormDialog>
  );
}

/** Asks before deleting a saved audience layer (`platform.layout.overlay_delete`); the people in it see the org layout again. */
function DeleteLayerDialog({ layer, onClose, onDeleted }: { layer: Overlay; onClose: () => void; onDeleted: () => void }) {
  const form = useForm({ formKey: null, initial: {}, onSubmit: () => deleteOverlay(layer.slug), onSuccess: onDeleted });
  return (
    <FormDialog
      danger
      form={form}
      title={`Delete ${layer.name}?`}
      description={`Its changes go away. The people it applies to (${describeAudience(layer.audience)}) see the layout everyone sees.`}
      submit="Delete layer"
      onClose={onClose}
    />
  );
}

interface Prompt {
  /** Names the prompt's draft: what it renames or creates. */
  key: string;
  title: string;
  label: string;
  initial: string;
  check?: (text: string) => string | null;
  run: (v: string) => void;
}

function NodeMenu({ entries, label }: { entries: MenuEntry[]; label: string }) {
  const trigger = useCallback((props: TriggerProps) => <IconButton icon="more" label={label} size="sm" {...props} />, [label]);
  return <Menu items={entries} renderTrigger={trigger} />;
}

type TriggerProps = { "aria-haspopup": "menu"; "aria-expanded": boolean; "aria-controls": string; onClick: () => void };

interface TreeProps {
  layout: Layout;
  /** The plugins' nodes (`pluginNodes`): shown read-only. */
  added: ReadonlySet<string>;
  push: (op: LayoutOp) => void;
  prompt: (p: Prompt) => void;
  selectedPage: string | null;
  onPage: (id: string) => void;
}

function SpacesTree({ layout, added, push, prompt, selectedPage, onPage }: TreeProps) {
  const [over, setOver] = useState<string | null>(null);
  const pages = Object.values(layout.pages);
  const allow = (key: string) => (e: DragEvent) => {
    if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
    e.preventDefault();
    setOver(key);
  };
  const dropOnSpace = (space: LayoutNode) => (e: DragEvent) => {
    e.preventDefault();
    setOver(null);
    const d = readDrag(e);
    if (!d) return;
    if (d.kind === "space" && d.id !== space.id) push({ op: "move", target: spaceAddress(d.id), before: space.id });
    if (d.kind === "nav") push({ op: "move", target: navAddress(d.space, d.id), ...(d.space === space.id ? { index: 0 } : { parent: spaceAddress(space.id) }) });
  };
  const dropOnNav = (space: LayoutNode, nav: LayoutNode) => (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setOver(null);
    const d = readDrag(e);
    if (!d || d.kind !== "nav" || (d.space === space.id && d.id === nav.id)) return;
    push({ op: "move", target: navAddress(d.space, d.id), before: nav.id, ...(d.space === space.id ? {} : { parent: spaceAddress(space.id) }) });
  };
  // Positions count only the layers' own nodes: the server places plugins' nodes after every layer.
  const moveBy = (list: LayoutNode[], node: LayoutNode, by: number, target: string) => {
    const to = list.indexOf(node) + by;
    if (to < 0 || to >= list.length) return;
    push({ op: "move", target, index: to });
  };
  /** The actions on a layer's own space or nav entry at `addr`, among its own `siblings`. */
  const actions = (addr: string, node: LayoutNode, siblings: LayoutNode[], rename: Prompt): MenuEntry[] => [
    { label: "Rename", onSelect: () => prompt(rename) },
    { label: node.hidden ? "Show" : "Hide", onSelect: () => push({ op: node.hidden ? "show" : "hide", target: addr }) },
    { label: "Move up", onSelect: () => moveBy(siblings, node, -1, addr) },
    { label: "Move down", onSelect: () => moveBy(siblings, node, 1, addr) },
    { kind: "separator" },
    { label: "Remove", danger: true, onSelect: () => push({ op: "remove", target: addr }) },
  ];
  const spaceDrag = (space: LayoutNode) => ({
    onDragStart: start({ kind: "space", space: space.id, id: space.id }),
    onDragOver: allow(`s:${space.id}`),
    onDrop: dropOnSpace(space),
  });
  const navDrag = (space: LayoutNode, nav: LayoutNode) => ({
    onDragStart: start({ kind: "nav", space: space.id, id: nav.id }),
    onDragOver: allow(`n:${space.id}/${nav.id}`),
    onDrop: dropOnNav(space, nav),
  });
  const options = [
    { value: "", label: "+ Add a page here…" },
    ...pages.map((p) => ({ value: p.id, label: p.title ?? p.id })),
  ];
  const spaces = layout.spaces.filter((s) => !added.has(spaceAddress(s.id)));
  return (
    <div className="bd-tree" onDragLeave={() => setOver(null)}>
      {layout.spaces.length === 0 ? <EmptyState icon="grid" title="No spaces yet" body="A space is a group of pages in the sidebar." /> : null}
      {layout.spaces.map((space) => {
        const addr = spaceAddress(space.id);
        const own = !added.has(addr);
        const entries = (space.nav ?? []).filter((n) => !added.has(navAddress(space.id, n.id)));
        const rename: Prompt = {
          key: `rename/${addr}`,
          title: "Rename space",
          label: "Title",
          initial: space.title ?? "",
          run: (title) => push({ op: "set", target: addr, values: { title } }),
        };
        return (
          <div key={space.id} className="bd-space" data-hidden={space.hidden || undefined}>
            <div
              className="bd-node bd-node--space"
              draggable={own}
              data-over={over === `s:${space.id}` || undefined}
              {...(own ? spaceDrag(space) : {})}
            >
              <span className="bd-grip" aria-hidden="true" style={own ? undefined : NO_GRIP}>
                ⋮⋮
              </span>
              <span className="bd-node__title">{space.title ?? space.id}</span>
              {space.hidden ? <span className="bd-tag">hidden</span> : null}
              {space.plugin || !own ? (
                <span className="bd-tag" title={own ? undefined : PLUGIN_TIP}>
                  plugin
                </span>
              ) : null}
              <span className="bd-spacer" />
              {own ? (
                <NodeMenu label={`${space.title ?? space.id} actions`} entries={actions(addr, space, spaces, rename)} />
              ) : null}
            </div>
            <ul className="bd-nav">
              {(space.nav ?? []).map((nav) => {
                const naddr = navAddress(space.id, nav.id);
                const page = nav.page ? layout.pages[nav.page] : undefined;
                const mine = !added.has(naddr);
                const relabel: Prompt = {
                  key: `rename/${naddr}`,
                  title: "Rename entry",
                  label: "Label",
                  initial: nav.label ?? "",
                  run: (label) => push({ op: "set", target: naddr, values: { label } }),
                };
                return (
                  <li
                    key={nav.id}
                    className="bd-node bd-node--nav"
                    draggable={mine}
                    data-hidden={nav.hidden || undefined}
                    data-over={over === `n:${space.id}/${nav.id}` || undefined}
                    data-selected={(nav.page !== undefined && nav.page === selectedPage) || undefined}
                    {...(mine ? navDrag(space, nav) : {})}
                  >
                    <span className="bd-grip" aria-hidden="true" style={mine ? undefined : NO_GRIP}>
                      ⋮⋮
                    </span>
                    <button type="button" className="bd-node__link" onClick={() => nav.page && onPage(nav.page)}>
                      {nav.label ?? nav.title ?? nav.id}
                    </button>
                    {!page ? <span className="bd-tag">no page</span> : null}
                    {nav.hidden ? <span className="bd-tag">hidden</span> : null}
                    {mine || !own ? null : (
                      <span className="bd-tag" title={PLUGIN_TIP}>
                        plugin
                      </span>
                    )}
                    <span className="bd-spacer" />
                    {mine ? (
                      <NodeMenu
                        label={`${nav.label ?? nav.id} actions`}
                        entries={actions(naddr, nav, entries, relabel)}
                      />
                    ) : null}
                  </li>
                );
              })}
              {own ? (
                <li className="bd-nav__add">
                  <Select
                    aria-label={`Add a page to ${space.title ?? space.id}`}
                    value=""
                    onChange={(pageId) => {
                      const page = layout.pages[pageId];
                      if (!page) return;
                      const id = pageId.replace(/[^a-z0-9._~-]+/g, "-").replace(/^-+/, "") || "entry";
                      push({ op: "add", parent: addr, node: { id, label: page.title ?? pageId, page: pageId } });
                    }}
                    options={options}
                  />
                </li>
              ) : null}
            </ul>
          </div>
        );
      })}
    </div>
  );
}

function Pages({ layout, selected, onSelect, onNew }: { layout: Layout; selected: string | null; onSelect: (id: string) => void; onNew: () => void }) {
  const pages = Object.values(layout.pages);
  return (
    <div className="bd-pages">
      <div className="bd-section__head">
        <h2>Pages</h2>
        <span className="bd-spacer" />
        <Button size="sm" icon="plus" onClick={onNew}>
          New page
        </Button>
      </div>
      <ul className="bd-page-list">
        {pages.map((p) => (
          <li key={p.id}>
            <button type="button" className="bd-page-item" aria-current={p.id === selected || undefined} onClick={() => onSelect(p.id)}>
              <span>{p.title ?? p.id}</span>
              <span className="pf-muted pf-small">{p.source ?? "page"}</span>
              {p.hidden ? <span className="bd-tag">hidden</span> : null}
            </button>
          </li>
        ))}
        {pages.length === 0 ? <li className="pf-muted pf-small">No pages yet.</li> : null}
      </ul>
    </div>
  );
}

interface LayoutValues {
  overlays: Overlay[];
}

/** The overlays that differ from what the server holds. */
const changedLayers = (overlays: readonly Overlay[], saved: readonly Overlay[]): Overlay[] =>
  overlays.filter((o) => JSON.stringify(o) !== JSON.stringify(saved.find((s) => s.slug === o.slug)));

/** A refused layer, named in the message, since every layer saves on its own. */
const layerFailure = (error: unknown, o: Overlay): unknown =>
  error instanceof ApiError ? new ApiError(error.status, error.code, `${o.slug === ORG ? "Everyone" : o.name}: ${error.message}`, "", { ...error.fields }) : error;

interface EditorProps {
  base: Layout;
  saved: Overlay[];
  /** The plugins that reach the admin, as the live sidebar gets them. */
  plugins: PluginInput[];
  reload: () => void;
}

function Editor({ base, saved, plugins, reload }: EditorProps) {
  const toast = useToast();
  const stored = useMemo(() => ordered(saved), [saved]);
  const [selected, setSelected] = useState(ORG);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [newLayer, setNewLayer] = useState(false);
  const [newPage, setNewPage] = useState(false);
  const [deleting, setDeleting] = useState<Overlay | null>(null);
  const [page, setPage] = useState<string | null>(null);
  const form = useForm({
    formKey: formKey("builder", "layout", saved.map((o) => `${o.slug}@${o.revision}`).join(",") || "new"),
    initial: { overlays: stored },
    onSubmit: async ({ overlays: all }: LayoutValues) => {
      for (const o of changedLayers(all, stored)) {
        try {
          await putOverlay(o.slug, { name: o.name, scope: o.scope, audience: o.audience, priority: o.priority, enabled: o.enabled, locked: o.locked, ops: o.ops });
        } catch (error) {
          throw layerFailure(error, o);
        }
      }
    },
    onSuccess: () => {
      toast({ message: "Layout saved", tone: "ok" });
      void refreshPlatform();
      reload();
    },
  });
  const overlays = form.values.overlays;
  const dirty = changedLayers(overlays, stored);
  const current = overlays.find((o) => o.slug === selected) ?? overlays[0] ?? orgOverlay();
  const plain = useMemo(() => resolve(base, previewOverlays(overlays, current.slug)), [base, overlays, current.slug]);
  const layout = useMemo(
    () => (plugins.length > 0 ? resolve(base, previewOverlays(overlays, current.slug, plugins)) : plain),
    [base, overlays, current.slug, plugins, plain],
  );
  const added = useMemo(() => pluginNodes(layout, plain), [layout, plain]);
  const ownSpaces = layout.spaces.filter((s) => !added.has(spaceAddress(s.id)));
  const warnings = layout.warnings.filter((w) => w.overlay === current.slug);
  const update = (slug: string, edit: (o: Overlay) => Overlay) => form.set("overlays", overlays.map((o) => (o.slug === slug ? edit(o) : o)));
  const pushAll = (ops: LayoutOp[]) => update(current.slug, (o) => ({ ...o, ops: ops.reduce(appendOp, o.ops) }));
  const push = (op: LayoutOp) => pushAll([op]);
  return (
    <>
      <form
        {...form.formProps}
        className="bd-layout"
        aria-label="Layout"
        onSubmit={(event) => {
          event.preventDefault();
        }}
      >
        <Toolbar>
          <Select
            aria-label="Layer"
            value={current.slug}
            onChange={setSelected}
            options={overlays.map((o) => ({ value: o.slug, label: o.slug === ORG ? "Everyone (organization)" : `${o.name} · ${describeAudience(o.audience)}` }))}
          />
          <Button size="sm" variant="ghost" icon="plus" onClick={() => setNewLayer(true)}>
            Audience layer
          </Button>
          {current.slug !== ORG ? (
            <Button
              size="sm"
              variant="ghost"
              icon="trash"
              disabled={form.submitting}
              onClick={() => {
                if (stored.some((o) => o.slug === current.slug)) {
                  setDeleting(current);
                  return;
                }
                form.set("overlays", overlays.filter((o) => o.slug !== current.slug));
                setSelected(ORG);
              }}
            >
              Delete layer
            </Button>
          ) : null}
          <Toolbar.Spacer />
          <span className="pf-muted pf-small">{dirty.length > 0 ? "Unsaved changes" : "All changes saved"}</span>
          <Button disabled={dirty.length === 0 || form.submitting} onClick={form.discard}>
            Discard
          </Button>
          <Button variant="primary" busy={form.submitting} disabled={dirty.length === 0} onClick={() => void form.submit()}>
            Save layout
          </Button>
        </Toolbar>
        <FormStatus form={form} />
        <div className="bd-layout__grid">
          <section className="bd-col">
            <div className="bd-section__head">
              <h2>Spaces</h2>
              <span className="bd-spacer" />
              <Button
                size="sm"
                icon="plus"
                onClick={() =>
                  setPrompt({
                    key: "new-space",
                    title: "New space",
                    label: "Title",
                    initial: "",
                    check: (title) => (layout.spaces.some((s) => s.id === slugify(title)) ? "A space with that name exists." : null),
                    run: (title) => push({ op: "add", parent: "space", node: { id: slugify(title), title, nav: [] } }),
                  })
                }
              >
                Space
              </Button>
            </div>
            <SpacesTree
              layout={layout}
              added={added}
              push={push}
              prompt={setPrompt}
              selectedPage={page}
              onPage={setPage}
            />
            <Pages layout={layout} selected={page} onSelect={setPage} onNew={() => setNewPage(true)} />
          </section>
          <section className="bd-col bd-col--wide">
            {page && layout.pages[page] && added.has(pageAddress(page)) ? (
              <EmptyState
                icon="box"
                title={layout.pages[page].title ?? "Plugin page"}
                body="A plugin adds this page and draws it. Layers cannot change it; the Plugins tab sets who gets it."
                action={<Button onClick={() => navigate(routePath({ tab: "plugins" }))}>Open Plugins</Button>}
              />
            ) : page && layout.pages[page] ? (
              <PageEditor key={page} page={layout.pages[page]} push={push} onRemoved={() => setPage(null)} address={pageAddress(page)} />
            ) : (
              <EmptyState icon="doc" title="Pick a page" body="Select a page to edit its views, or create a new one." />
            )}
          </section>
          <aside className="bd-col bd-changes" aria-label="Changes in this layer">
            <div className="bd-section__head">
              <h2>Changes in this layer</h2>
            </div>
            {current.slug !== ORG ? (
              <SettingGroup label="Applies to">
                <AudiencePicker value={current.audience} onChange={(audience) => update(current.slug, (o) => ({ ...o, audience }))} />
              </SettingGroup>
            ) : null}
            <SettingCheck
              label="Lock hides (people cannot show what this layer hides)"
              checked={current.locked}
              onChange={(locked) => update(current.slug, (o) => ({ ...o, locked }))}
            />
            {current.ops.length === 0 ? <p className="pf-muted pf-small">No changes yet. Edit the spaces and pages to add some.</p> : null}
            <ol className="bd-ops">
              {current.ops.map((op, i) => {
                const warn = warnings.find((w) => w.op === i);
                return (
                  <li key={`${i}-${JSON.stringify(op)}`}>
                    <span className="bd-ops__text">
                      {describeOp(op)}
                      {warn ? <span className="bd-warn"> · skipped: {warn.code.replace(/_/g, " ")}</span> : null}
                    </span>
                    <IconButton icon="close" size="sm" label="Undo this change" onClick={() => update(current.slug, (o) => ({ ...o, ops: o.ops.filter((_, j) => j !== i) }))} />
                  </li>
                );
              })}
            </ol>
          </aside>
        </div>
      </form>
      {prompt ? <PromptDialog prompt={prompt} onClose={() => setPrompt(null)} /> : null}
      {deleting ? (
        <DeleteLayerDialog
          layer={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            const rest = overlays.filter((o) => o.slug !== deleting.slug);
            const unsaved = changedLayers(rest, stored).length > 0;
            toast({ message: `Deleted ${deleting.name}`, hint: unsaved ? "Your unsaved changes in other layers are still here." : undefined, tone: "ok" });
            setDeleting(null);
            void refreshPlatform();
            if (!unsaved) {
              form.discard();
              reload();
              return;
            }
            form.set("overlays", rest);
            setSelected(ORG);
          }}
        />
      ) : null}
      {newLayer ? (
        <AudienceDialog
          taken={overlays.map((o) => o.slug)}
          onClose={() => setNewLayer(false)}
          onCreate={(o) => {
            form.set("overlays", [...overlays, o]);
            setSelected(o.slug);
          }}
        />
      ) : null}
      {newPage ? (
        <NewPageDialog
          spaces={ownSpaces}
          taken={Object.keys(layout.pages)}
          onClose={() => setNewPage(false)}
          onCreate={(ops, id) => {
            pushAll(ops);
            setPage(id);
          }}
        />
      ) : null}
    </>
  );
}

export function LayoutTab() {
  const load = useCallback(async () => {
    const [base, overlays, plugins] = await Promise.all([
      layoutBase().catch(() => emptyLayout()),
      listOverlays(),
      // The plugins that reach the admin, as the live sidebar gets them. Without them the preview still works.
      layoutInputs().then((inputs) => inputs.plugins, (): PluginInput[] => []),
    ]);
    return { base, overlays, plugins };
  }, []);
  const data = useAsync("layout-editor", load);
  if (data.error) return <EmptyState title="Could not load the layout" body={errorText(data.error)} action={<Button onClick={data.refresh}>Try again</Button>} />;
  if (!data.data) return <Spinner />;
  const { base, overlays, plugins } = data.data;
  const key = overlays.map((o) => `${o.slug}@${o.revision}`).join(",");
  return <Editor key={key} base={base} saved={overlays} plugins={plugins} reload={data.refresh} />;
}
