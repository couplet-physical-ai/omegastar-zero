// docs.templates (param ds): the templates for a space (every space's plus its own), by category. Preview one in a
// side panel, use it (space, parent, title → the new page opens). Admins create templates and delete theirs.

import { memo, useMemo, useState } from "react";
import { FileText, Plus, Trash2 } from "lucide-react";
import { ConfirmDialog, Drawer } from "../../host/ui";
import type { PageProps } from "../../host/omega";
import { asConnectError } from "../../host/connect";
import { paths } from "../../data/client";
import { useDocsQuery, useMe } from "../../data/hooks";
import { cache, docs } from "../../data/store";
import type { DocSpace, ListOut, Template } from "../../data/types";
import { docsRef, lastDocsSpace } from "../../shell/nav";
import { useDocsView } from "../../shell/view";
import { DocsEmpty, DocsProblem, Skeleton } from "../../shell/ui";
import { Section, SpaceSelect, StaticDoc, useSpaceIndex } from "../home/kit";
import { CreateTemplate, templateScopes } from "./CreateTemplate";
import { UseTemplate } from "./UseTemplate";

/** Categories in first-seen order (the server's), General last; templates by name inside each. */
export function byCategory(items: Template[]): [string, Template[]][] {
  const groups = new Map<string, Template[]>();
  for (const t of items) {
    const c = t.category.trim() || "General";
    groups.set(c, [...(groups.get(c) ?? []), t]);
  }
  // oxlint-disable-next-line unicorn/no-array-sort -- sorts an array this code owns, as in the Folio source
  return [...groups].map(([c, ts]): [string, Template[]] => [c, ts.sort((a, b) => a.name.localeCompare(b.name))]).sort(([a], [b]) => Number(a === "General") - Number(b === "General"));
}

const mayManage = (t: Template, superAdmin: boolean, byKey: Map<string, DocSpace>) => (t.space ? superAdmin || byKey.get(t.space.key)?.my_level === "admin" : superAdmin);

export default function DocsTemplatesPage(props: PageProps) {
  const { open, setParams } = props;
  const spaces = useSpaceIndex();
  const me = useMe();
  const superAdmin = !!me.data?.super_admin;
  const asked = props.tab.page.params?.ds ?? "";
  const remembered = lastDocsSpace();
  const ds = asked || (remembered && spaces.byKey.has(remembered) ? remembered : "");
  const space = spaces.byKey.get(ds);
  useDocsView(props, { title: "Templates", trail: space ? [{ label: space.name, icon: space.icon, to: docsRef.space(space.key) }, { label: "Templates" }] : [{ label: "Templates" }], space: ds || null });
  const q = useDocsQuery<ListOut<Template>>(paths.templates(ds || undefined));
  const [preview, setPreview] = useState<Template | null>(null);
  const [using, setUsing] = useState<Template | null>(null);
  const [creating, setCreating] = useState(false);
  const groups = useMemo(() => byCategory(q.data?.items ?? []), [q.data]);
  const scopes = templateScopes(superAdmin, spaces.list);
  const use = (t: Template) => (setPreview(null), setUsing(t));
  return (
    <div className="page dx-view dv-view">
      <div className="dv-wrap">
        <header className="dv-head">
          <div>
            <h1 className="dv-h1">Templates</h1>
            <p className="dv-sub">Start a page from a shape that already works.</p>
          </div>
          <span className="dv-head-grow" />
          <label className="dv-filter-item">
            For
            <SpaceSelect value={ds} onChange={(v) => setParams({ ds: v })} spaces={spaces.list} any="Every space" label="Templates for" />
          </label>
          {scopes.length > 0 && (
            <button type="button" className="btn" onClick={() => setCreating(true)}>
              <Plus aria-hidden /> Create template
            </button>
          )}
        </header>
        <Gallery q={q} groups={groups} space={space} onPreview={setPreview} onUse={use} />
      </div>
      {preview && <Preview template={preview} listKey={paths.templates(ds || undefined)} canManage={mayManage(preview, superAdmin, spaces.byKey)} onUse={() => use(preview)} onClose={() => setPreview(null)} />}
      {using && <UseTemplate template={using} spaces={spaces.list} initialSpace={ds} onClose={() => setUsing(null)} onCreated={(p) => (setUsing(null), open(docsRef.page(p.space_key, p.id)))} />}
      {creating && <CreateTemplate scopes={scopes} initialScope={ds} categories={groups.map(([c]) => c)} onClose={() => setCreating(false)} onCreated={(t) => (setCreating(false), setPreview(t))} />}
    </div>
  );
}

function Gallery({ q, groups, space, onPreview, onUse }: {
  q: { data?: ListOut<Template>; loading: boolean; error?: unknown; refresh(): unknown }; groups: [string, Template[]][]; space?: DocSpace; onPreview(t: Template): void; onUse(t: Template): void;
}) {
  if (!q.data && q.loading) return <Skeleton rows={6} />;
  if (!q.data && q.error) return <DocsProblem error={q.error} what="Templates" missing="Templates aren't available here yet" onRetry={() => void q.refresh()} />;
  if (!groups.length) return <DocsEmpty title="No templates yet">{space ? `Neither ${space.name} nor Docs as a whole has templates.` : "Admins can add templates here."}</DocsEmpty>;
  return (
    <>
      {groups.map(([cat, ts]) => (
        <Section key={cat} title={cat} aside={<span className="dv-count">{ts.length}</span>}>
          <ul className="dv-tpl-grid">
            {ts.map((t) => <TemplateCard key={t.id} t={t} onPreview={onPreview} onUse={onUse} />)}
          </ul>
        </Section>
      ))}
    </>
  );
}

const TemplateCard = memo(function TemplateCard({ t, onPreview, onUse }: { t: Template; onPreview(t: Template): void; onUse(t: Template): void }) {
  return (
    <li className="dv-tpl">
      <button type="button" className="dv-tpl-open" onClick={() => onPreview(t)} aria-label={`Preview ${t.name}`}>
        <TemplateIcon icon={t.icon} />
        <span className="dv-tpl-name">
          {t.name}
          {t.space && <span className="dv-key"> · {t.space.name}</span>}
        </span>
        <span className="dv-tpl-desc">{t.description}</span>
      </button>
      <button type="button" className="btn dv-tpl-use" onClick={() => onUse(t)} aria-label={`Use ${t.name}`}>
        Use
      </button>
    </li>
  );
});

function TemplateIcon({ icon }: { icon: string | null }) {
  if (icon) return <span className="dx-emoji" style={{ fontSize: 19, width: 22, height: 22 }} aria-hidden>{icon}</span>;
  return <FileText size={18} className="dx-glyph" aria-hidden />;
}

function Preview({ template, listKey, canManage, onUse, onClose }: { template: Template; listKey: string; canManage: boolean; onUse(): void; onClose(): void }) {
  const q = useDocsQuery<Template>(paths.template(template.id));
  const [asking, setAsking] = useState(false);
  const remove = async () => {
    try {
      await docs().deleteTemplate(template.id);
    } catch (e) {
      throw new Error(asConnectError(e).message || "It wasn't deleted. Try again.", { cause: e });
    }
    cache.set<ListOut<Template>>(listKey, (l) => (l ? { ...l, items: l.items.filter((x) => x.id !== template.id) } : l));
    cache.invalidate(/^\/templates/);
    onClose();
  };
  const footer = (
    <>
      {canManage && (
        <button type="button" className="btn ghost danger" onClick={() => setAsking(true)}>
          <Trash2 aria-hidden /> Delete template
        </button>
      )}
      <span className="dv-head-grow" />
      <button type="button" className="btn primary" onClick={onUse}>Use template</button>
    </>
  );
  return (
    <>
      <Drawer open={!asking} title={template.name} onClose={onClose} footer={footer} className="dv-preview-drawer">
        <p className="osui-modal-desc">{template.description}</p>
        <p className="dv-preview-facts">{template.category} · {template.space ? `${template.space.name} only` : "Every space"}</p>
        <div className="dv-preview" aria-label="Preview">
          {q.data ? <StaticDoc doc={q.data.content} /> : q.error ? <p className="dv-note">The preview didn't load.</p> : <Skeleton rows={6} />}
        </div>
      </Drawer>
      <ConfirmDialog open={asking} title={`Delete “${template.name}”?`} message="Pages made from it stay as they are. The template can't be brought back." confirmLabel="Delete template" tone="danger" onConfirm={remove} onCancel={() => setAsking(false)} />
    </>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
