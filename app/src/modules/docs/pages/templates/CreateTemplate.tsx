// "Create template" from scratch (the body in Markdown) or from a page ("Save as template…": its content as it is
// now, checked first for whether that makes it readable by more people). Global: super admins; a space: its admins.

import { useEffect, useState } from "react";
import { AlertCircle } from "lucide-react";
import { Button, Dialog, Field } from "../../host/ui";
import { asConnectError } from "../../host/connect";
import { sayError } from "../../data/codeWords";
import { cache, docs } from "../../data/store";
import type { DocSpace, Template } from "../../data/types";
import { focusFirstField, submitOnEnter } from "../home/kit";

const STARTER = "## Summary\n\n## Details\n\n## Next steps\n";

/** The page a template is made from: its content goes as it is now. Only its admins may widen who reads it. */
export interface TemplateSource {
  id: string;
  title: string;
  admin: boolean;
}

/** Whether a template from `from` in `scope` would be read more widely than the page (null: unknown, or no page). */
function useWidens(from: TemplateSource | undefined, scope: string): boolean | null {
  const [widens, setWidens] = useState<boolean | null>(null);
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes, as in the Folio source
    setWidens(null);
    if (!from) return;
    let on = true;
    void docs().templateWidens({ space_key: scope || null, name: from.title || "Untitled", from_page_id: from.id }).then((r) => on && setWidens(r.widens ?? null), () => {});
    return () => void (on = false);
  }, [from, scope]);
  return widens;
}

export function CreateTemplate({ scopes, initialScope, categories, onClose, onCreated, from }: {
  /** "" = global (offered to super admins), else space keys you admin. */
  scopes: { value: string; label: string }[]; initialScope: string; categories: string[]; onClose(): void; onCreated(t: Template): void;
  from?: TemplateSource;
}) {
  const [scope, setScope] = useState(scopes.some((s) => s.value === initialScope) ? initialScope : (scopes[0]?.value ?? ""));
  const asked = useWidens(from, scope);
  const [refusedWide, setRefusedWide] = useState(false);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies, react/set-state-in-effect -- dependencies chosen on purpose, as in the Folio source; resets local state when its input changes, as in the Folio source
  useEffect(() => setRefusedWide(false), [scope]);
  const widens = asked === true || refusedWide;
  const blocked = widens && !from?.admin;
  const reach = scope ? `everyone who can see ${scopes.find((s) => s.value === scope)?.label.replace(/ only$/, "") ?? scope}` : "everyone in your organization";
  const [name, setName] = useState(from?.title.trim() ?? "");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("");
  const [icon, setIcon] = useState("");
  const [markdown, setMarkdown] = useState(STARTER);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const go = async () => {
    if (!name.trim()) return setError("Give the template a name.");
    setBusy(true);
    setError(null);
    try {
      const body = from ? { from_page_id: from.id, ...(widens && from.admin ? { widen: true } : {}) } : { markdown };
      const t = await docs().createTemplate({ space_key: scope || null, name: name.trim(), description: description.trim(), category: category.trim() || "General", ...(icon.trim() ? { icon: icon.trim() } : {}), ...body });
      cache.invalidate(/^\/templates/);
      onCreated(t);
    } catch (e) {
      setBusy(false);
      if (asConnectError(e).code === "docs_template_widens") return setRefusedWide(true);
      setError(sayError(e, "The template wasn't saved. Try again."));
    }
  };
  const footer = (
    <>
      <Button onClick={onClose} disabled={busy}>Cancel</Button>
      {!blocked && <Button variant="primary" pending={busy} onClick={() => void go()}>{widens ? "Publish anyway" : "Create template"}</Button>}
    </>
  );
  return (
    <Dialog open title={from ? "Save as template" : "Create a template"} onClose={onClose} footer={footer} className="dv-dialog-wide">
      <form className="dv-form" ref={focusFirstField} onSubmit={(e) => (e.preventDefault(), void go())} onKeyDown={(e) => submitOnEnter(e, () => void go())}>
        <Field label="Name" value={name} onChange={setName} required placeholder="Incident review" maxLength={120} />
        <Field label="Description" value={description} onChange={setDescription} placeholder="What it's for, in a line." maxLength={300} />
        <div className="dv-form-pair">
          <div className="osui-field">
            <label className="osui-label" htmlFor="dv-tpl-cat">Category</label>
            <input id="dv-tpl-cat" className="osui-input" list="dv-tpl-cats" value={category} onChange={(e) => setCategory(e.target.value)} placeholder="General" maxLength={60} />
            <datalist id="dv-tpl-cats">{categories.map((c) => <option key={c} value={c} />)}</datalist>
          </div>
          <Field label="Icon" value={icon} onChange={(v) => setIcon(v.slice(0, 8))} placeholder="📝" maxLength={8} />
        </div>
        {scopes.length > 1 && <Field label="For" type="select" required value={scope} onChange={setScope} options={scopes} />}
        {from ? (
          <p className="dv-form-hint">The template starts as this page's content as it is now.</p>
        ) : (
          <Field label="Body" type="textarea" rows={10} value={markdown} onChange={setMarkdown} hint="Markdown. {{date}}, {{me}} and {{space}} are filled in when someone uses it." />
        )}
        {widens && (
          <p className="dv-form-warn" role="status">
            <AlertCircle size={14} aria-hidden />
            <span>
              {blocked
                ? `A template here would make this page's text readable by ${reach}, including people the page doesn't show it to, so it can't be saved there. Pick a space whose readers can already see the page, or ask an admin of the page.`
                : `This page's text becomes readable by ${reach}, including people the page doesn't show it to.`}
            </span>
          </p>
        )}
        {error && <p className="dv-form-error" role="alert">{error}</p>}
      </form>
    </Dialog>
  );
}

/** Where you may add templates: everywhere (super admin), and each space you admin. */
export function templateScopes(superAdmin: boolean, spaces: DocSpace[]): { value: string; label: string }[] {
  const mine = spaces.filter((s) => s.my_level === "admin").map((s) => ({ value: s.key, label: `${s.name} only` }));
  return superAdmin ? [{ value: "", label: "Every space" }, ...mine] : mine;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
