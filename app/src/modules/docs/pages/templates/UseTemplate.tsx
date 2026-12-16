// "Use template": where the new page goes (a space, a parent page or the top level) and its title. The server fills
// the template's {{date}}, {{me}} and {{space}}; the new page opens as soon as it exists.

import { useMemo, useState } from "react";
import { fieldAria, FormField, formKey, useForm } from "../../../../ui";
import { Button, Dialog, Field, FormDialog } from "../../host/ui";
import { withWords } from "../../host/connect";
import { savedAnyway, sayError } from "../../data/codeWords";
import { createPage } from "../../data/actions";
import { useTree } from "../../data/hooks";
import { atLeast, type DocSpace, type Page, type Template } from "../../data/types";
import { pageTitle } from "../../rules";
import { spaceCreator } from "../../shell/sidebar/CreateSpaceDialog";
import { PageGlyph } from "../../shell/ui";
import { SpaceSelect, titleOf, Typeahead, type Choice } from "../home/kit";

/** Spaces you can add pages to. */
export const writable = (spaces: DocSpace[]) => spaces.filter((s) => atLeast(s.my_level, "edit") && !s.archived_at);

interface UseValues {
  title: string;
  space: string;
  /** The page it goes under ("" for the top level) and its title, as the field shows it. */
  parentId: string;
  parentLabel: string;
}

export function UseTemplate({ template, spaces, initialSpace, onClose, onCreated }: {
  template: Template; spaces: DocSpace[]; initialSpace: string; onClose(): void; onCreated(page: Page): void;
}) {
  const choices = writable(spaces);
  const [made, setMade] = useState(false);
  const form = useForm({
    formKey: formKey("docs", "use-template", template.id),
    initial: { title: "", space: choices.some((s) => s.key === initialSpace) ? initialSpace : (choices[0]?.key ?? ""), parentId: "", parentLabel: "" },
    rules: { title: pageTitle, space: { label: "Space", required: true } },
    // POST /templates/{id}/use makes the page as POST /pages does: it names title and parent_id in error.fields.
    serverFields: { parent_id: "parentId", space_key: "space" },
    onSubmit: async (v: UseValues): Promise<Page | null> => {
      try {
        return await createPage({ space: v.space, parent: v.parentId || null, template: template.id, title: v.title.trim() || undefined });
      } catch (e) {
        // Made all the same (no id of ours to open it by): said, and the dialog keeps nothing to send again.
        if (savedAnyway(e)) return null;
        throw withWords(e, sayError(e, "The page wasn't created. Try again."));
      }
    },
    onSuccess: (page) => (page ? onCreated(page) : setMade(true)),
  });
  const { space } = form.values;
  const tree = useTree(space || null);
  const search = useMemo(() => {
    const nodes = tree.index ? [...tree.index.byId.values()] : [];
    return async (q: string): Promise<Choice[]> => {
      const w = q.toLowerCase();
      return nodes.filter((n) => !w || n.title.toLowerCase().includes(w)).slice(0, 8).map((n) => ({ id: n.id, label: titleOf(n.title), icon: <PageGlyph icon={n.icon} size={14} /> }));
    };
  }, [tree.index]);

  if (made)
    return (
      <Dialog open title={`New page from “${template.name}”`} onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Close</Button>}>
        <p role="status">The page was made. It's in the space's page tree.</p>
      </Dialog>
    );
  if (!choices.length)
    return (
      <Dialog open title={`New page from “${template.name}”`} onClose={onClose} footer={<Button onClick={onClose}>Cancel</Button>}>
        <p className="osui-modal-desc">You can't add pages to any space yet. Ask a space's admin for edit access.</p>
      </Dialog>
    );
  const parent = form.values.parentId ? { id: form.values.parentId, label: form.values.parentLabel } : null;
  return (
    <FormDialog form={form} title={`New page from “${template.name}”`} submit="Create page" submitDisabled={!space} onClose={onClose} formClassName="dv-form">
      <Field name="title" label="Title" placeholder={template.name} autoFocus />
      <FormField name="space" label="Space" className="osui-field">
        {(f) => (
          <SpaceSelect
            id={f.id}
            name={f.name}
            value={space}
            onChange={(v) => form.patch({ space: v, parentId: "", parentLabel: "" })}
            onBlur={f.onBlur}
            spaces={choices}
            create={spaceCreator}
            {...fieldAria(f)}
          />
        )}
      </FormField>
      <FormField name="parentId" label="Inside" className="osui-field">
        {(f) => <Typeahead id={f.id} label="Inside" placeholder="Top level of the space" search={search} value={parent} onPick={(c) => form.patch({ parentId: c?.id ?? "", parentLabel: c?.label ?? "" })} {...fieldAria(f)} />}
      </FormField>
    </FormDialog>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
