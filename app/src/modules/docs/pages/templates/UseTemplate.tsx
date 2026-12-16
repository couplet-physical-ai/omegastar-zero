// "Use template": where the new page goes (a space, a parent page or the top level) and its title. The server fills
// the template's {{date}}, {{me}} and {{space}}; the new page opens as soon as it exists.

import { useMemo, useState } from "react";
import { Button, Dialog, Field } from "../../host/ui";
import { savedAnyway, sayError } from "../../data/codeWords";
import { createPage } from "../../data/actions";
import { useTree } from "../../data/hooks";
import { atLeast, type DocSpace, type Page, type Template } from "../../data/types";
import { PageGlyph } from "../../shell/ui";
import { focusFirstField, SpaceSelect, submitOnEnter, titleOf, Typeahead, type Choice } from "../home/kit";

/** Spaces you can add pages to. */
export const writable = (spaces: DocSpace[]) => spaces.filter((s) => atLeast(s.my_level, "edit") && !s.archived_at);

export function UseTemplate({ template, spaces, initialSpace, onClose, onCreated }: {
  template: Template; spaces: DocSpace[]; initialSpace: string; onClose(): void; onCreated(page: Page): void;
}) {
  const choices = writable(spaces);
  const [space, setSpace] = useState(choices.some((s) => s.key === initialSpace) ? initialSpace : (choices[0]?.key ?? ""));
  const [parent, setParent] = useState<Choice | null>(null);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState(false);
  const tree = useTree(space || null);
  const search = useMemo(() => {
    const nodes = tree.index ? [...tree.index.byId.values()] : [];
    return async (q: string): Promise<Choice[]> => {
      const w = q.toLowerCase();
      return nodes.filter((n) => !w || n.title.toLowerCase().includes(w)).slice(0, 8).map((n) => ({ id: n.id, label: titleOf(n.title), icon: <PageGlyph icon={n.icon} size={14} /> }));
    };
  }, [tree.index]);

  const go = async () => {
    if (!space) return setError("Choose a space for the page.");
    setBusy(true);
    setError(null);
    try {
      const page = await createPage({ space, parent: parent?.id ?? null, template: template.id, title: title.trim() || undefined });
      onCreated(page);
    } catch (e) {
      // Made all the same (no id of ours to open it by): said, and the dialog keeps nothing to send again.
      if (savedAnyway(e)) return setMade(true);
      setError(sayError(e, "The page wasn't created. Try again."));
      setBusy(false);
    }
  };

  if (made)
    return (
      <Dialog open title={`New page from “${template.name}”`} onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Close</Button>}>
        <p role="status">The page was made. It's in the space's page tree.</p>
      </Dialog>
    );
  const footer = (
    <>
      <Button onClick={onClose} disabled={busy}>Cancel</Button>
      <Button variant="primary" pending={busy} disabled={!space} onClick={() => void go()}>Create page</Button>
    </>
  );
  return (
    <Dialog open title={`New page from “${template.name}”`} onClose={onClose} footer={footer}>
      {choices.length ? (
        <form className="dv-form" ref={focusFirstField} onSubmit={(e) => (e.preventDefault(), void go())} onKeyDown={(e) => submitOnEnter(e, () => void go())}>
          <Field label="Title" value={title} onChange={setTitle} placeholder={template.name} maxLength={255} />
          <div className="osui-field">
            <label className="osui-label" htmlFor="dv-use-space">Space</label>
            <SpaceSelect id="dv-use-space" value={space} onChange={(v) => (setSpace(v), setParent(null))} spaces={choices} required />
          </div>
          <div className="osui-field">
            <label className="osui-label" htmlFor="dv-use-parent">Inside</label>
            <Typeahead id="dv-use-parent" label="Inside" placeholder="Top level of the space" search={search} value={parent} onPick={setParent} />
          </div>
          {error && <p className="dv-form-error" role="alert">{error}</p>}
        </form>
      ) : (
        <p className="osui-modal-desc">You can't add pages to any space yet. Ask a space's admin for edit access.</p>
      )}
    </Dialog>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
