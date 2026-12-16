// Create a space: a name, its key (suggested from the name until you change it; it can't change later) and what
// it's for. The server's refusals show in words on the field they're about.

import { useId, useState, type FormEvent } from "react";
import { Button, Dialog, Field } from "../../host/ui";
import { CircleAlert } from "lucide-react";
import type { DocSpace } from "../../data/types";
import { createSpace } from "./spaceActions";
import { cleanKey, KEY_RE, KEY_RULE, spaceFailure, suggestKey, type SpaceFailure } from "./spaceKey";

export interface CreateSpaceDialogProps {
  /** Keys already in use (the suggestion steps around them). */
  taken: ReadonlySet<string>;
  onClose(): void;
  onCreated(space: DocSpace): void;
}

interface Draft {
  name: string;
  key: string;
  /** The key was typed, so the name no longer rewrites it. */
  keyEdited: boolean;
  description: string;
}

function keyProblem(d: Draft, shown: boolean, taken: ReadonlySet<string>, fail: SpaceFailure | null): string | undefined {
  if (fail?.field === "key") return fail.words;
  if (!shown) return undefined;
  if (!KEY_RE.test(d.key)) return KEY_RULE;
  return taken.has(d.key) ? `Another space already uses ${d.key}. Pick a different key.` : undefined;
}

export function CreateSpaceDialog({ taken, onClose, onCreated }: CreateSpaceDialogProps) {
  const [d, setD] = useState<Draft>({ name: "", key: "", keyEdited: false, description: "" });
  const [tried, setTried] = useState(false);
  const [pending, setPending] = useState(false);
  const [fail, setFail] = useState<SpaceFailure | null>(null);
  const form = useId();
  const name = d.name.trim();
  // A typed key is checked once it could be whole (2+ characters), not at its first letter.
  const keyError = keyProblem(d, tried || (d.keyEdited && d.key.length >= 2), taken, fail);
  const nameError = tried && !name ? "Give the space a name." : undefined;

  const edit = (patch: Partial<Draft>) => {
    setFail(null);
    setD((cur) => {
      const next = { ...cur, ...patch };
      return patch.name !== undefined && !next.keyEdited ? { ...next, key: suggestKey(next.name, taken) } : next;
    });
  };
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    setTried(true);
    if (!name || keyProblem(d, true, taken, null)) return;
    setPending(true);
    try {
      onCreated(await createSpace({ kind: "team", name, key: d.key, description: d.description.trim() || undefined }));
    } catch (err) {
      setFail(spaceFailure(err, d.key));
    } finally {
      setPending(false);
    }
  };

  const footer = (
    <>
      <Button onClick={onClose} disabled={pending}>Cancel</Button>
      <Button type="submit" form={form} variant="primary" pending={pending}>Create space</Button>
    </>
  );
  return (
    <Dialog open title="Create a space" onClose={onClose} footer={footer} className="docs-create-space">
      <form id={form} className="docs-create-form" onSubmit={(e) => void submit(e)} noValidate>
        <Field label="Name" required value={d.name} onChange={(v) => edit({ name: v })} placeholder="Field operations" maxLength={120} error={nameError} />
        <Field
          label="Key"
          required
          value={d.key}
          onChange={(v) => edit({ key: cleanKey(v), keyEdited: cleanKey(v) !== "" })}
          maxLength={16}
          error={keyError}
          hint={keyError ? undefined : `Part of every link to this space, like docs/${d.key || "KEY"}. It can't change later.`}
        />
        <Field label="What it's for" type="textarea" rows={3} value={d.description} onChange={(v) => edit({ description: v })} placeholder="Optional" maxLength={2000} />
        {fail?.field === null && (
          <p className="docs-form-error" role="alert">
            <CircleAlert size={13} aria-hidden />
            {fail.words}
          </p>
        )}
      </form>
    </Dialog>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
