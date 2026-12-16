// "Create template" from scratch (the body in Markdown) or from a page ("Save as template…": its content as it is
// now, checked first for whether that makes it readable by more people). Global: super admins; a space: its admins.

import { useEffect, useState } from "react";
import { AlertCircle } from "lucide-react";
import { formKey, SelectField, useForm } from "../../../../ui";
import { Field, FormDialog } from "../../host/ui";
import { asConnectError, withWords } from "../../host/connect";
import { sayError } from "../../data/codeWords";
import { cache, docs } from "../../data/store";
import type { DocSpace, Template } from "../../data/types";
import { templateRules, type TemplateValues } from "../../rules";
import { spaceCreator } from "../../shell/sidebar/CreateSpaceDialog";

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
  const [refusedWide, setRefusedWide] = useState(false);
  const form = useForm({
    formKey: formKey("docs", "template", "new", from?.id),
    initial: {
      name: from?.title.trim() ?? "",
      description: "",
      category: "",
      icon: "",
      scope: scopes.some((s) => s.value === initialScope) ? initialScope : (scopes[0]?.value ?? ""),
      markdown: STARTER,
    },
    rules: templateRules,
    onSubmit: async (v: TemplateValues): Promise<Template | null> => {
      const wide = refusedWide || asked === true;
      const body = from ? { from_page_id: from.id, ...(wide && from.admin ? { widen: true } : {}) } : { markdown: v.markdown };
      try {
        const t = await docs().createTemplate({ space_key: v.scope || null, name: v.name.trim(), description: v.description.trim(), category: v.category.trim() || "General", ...(v.icon.trim() ? { icon: v.icon.trim() } : {}), ...body });
        cache.invalidate(/^\/templates/);
        return t;
      } catch (e) {
        // The server's own check that it widens: the note below says so and the button asks again, with nothing lost.
        if (asConnectError(e).code === "docs_template_widens") return (setRefusedWide(true), null);
        throw withWords(e, sayError(e, "The template wasn't saved. Try again."));
      }
    },
    onSuccess: (t) => t && onCreated(t),
  });
  const { scope } = form.values;
  const asked = useWidens(from, scope);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies, react/set-state-in-effect -- dependencies chosen on purpose, as in the Folio source; resets local state when its input changes, as in the Folio source
  useEffect(() => setRefusedWide(false), [scope]);
  const widens = asked === true || refusedWide;
  const blocked = widens && !from?.admin;
  const reach = scope ? `everyone who can see ${scopes.find((s) => s.value === scope)?.label.replace(/ only$/, "") ?? scope}` : "everyone in your organization";
  return (
    <FormDialog
      form={form}
      title={from ? "Save as template" : "Create a template"}
      submit={blocked ? null : widens ? "Publish anyway" : "Create template"}
      onClose={onClose}
      className="dv-dialog-wide"
      formClassName="dv-form"
    >
      <Field name="name" label="Name" placeholder="Incident review" autoFocus />
      <Field name="description" label="Description" placeholder="What it's for, in a line." />
      <div className="dv-form-pair">
        <Field name="category" label="Category" placeholder="General" list="dv-tpl-cats" />
        <datalist id="dv-tpl-cats">{categories.map((c) => <option key={c} value={c} />)}</datalist>
        <Field name="icon" label="Icon" clean={(v) => v.slice(0, 8)} placeholder="📝" />
      </div>
      {scopes.length > 1 && <SelectField name="scope" label="For" options={scopes} create={spaceCreator} />}
      {from ? (
        <p className="dv-form-hint">The template starts as this page's content as it is now.</p>
      ) : (
        <Field name="markdown" label="Body" type="textarea" rows={10} hint="Markdown. {{date}}, {{me}} and {{space}} are filled in when someone uses it." />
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
    </FormDialog>
  );
}

/** Where you may add templates: everywhere (super admin), and each space you admin. */
export function templateScopes(superAdmin: boolean, spaces: DocSpace[]): { value: string; label: string }[] {
  const mine = spaces.filter((s) => s.my_level === "admin").map((s) => ({ value: s.key, label: `${s.name} only` }));
  return superAdmin ? [{ value: "", label: "Every space" }, ...mine] : mine;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
