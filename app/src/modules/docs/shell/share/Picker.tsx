// "Add people, departments, teams or roles": the app's shared picker over GET /principals, results grouped by kind,
// then a level and Add. The key sent is exactly the one the server gave; labels are only for reading.

import { useCallback, useEffect, useId, useRef } from "react";
import { PeoplePicker, type PrincipalKind as PickKind, type PrincipalRef, type PrincipalSource, useForm } from "../../../../ui";
import { docs } from "../../data/store";
import type { Level, Principal } from "../../data/types";
import { LEVEL_WORDS, isGroup, peopleCount, principalLabel } from "./summary";
import { LevelSelect } from "./parts";

export const PICK_KINDS = "person,department,team,group,role";
/** What the picker offers: the server adds Everyone whenever the words match it. */
const KINDS: readonly PickKind[] = ["everyone", "person", "department", "team", "group", "role"];
const LABEL = "Add people, departments, teams or roles";

export interface PickerProps {
  /** Who already has access and at what level (by key). */
  existing: ReadonlyMap<string, Level>;
  onAdd(p: Principal, level: Level): void;
  /** A line under the field: what adding does here. */
  note?: string;
  autoFocus?: boolean;
}

/** A row of GET /principals as the picker shows it. */
export function toRef(p: Principal): PrincipalRef {
  const count = isGroup(p.kind) && typeof p.member_count === "number" ? peopleCount(p.member_count) : "";
  return { key: p.principal, kind: p.kind, label: principalLabel(p), detail: [p.sublabel, count].filter(Boolean).join(" · ") || null, photo_url: p.avatar_url ?? null };
}

export function Picker({ existing, onAdd, note, autoFocus }: PickerProps) {
  const inputId = useId();
  const addBtn = useRef<HTMLButtonElement | null>(null);
  const seen = useRef(new Map<string, Principal>());
  // No draft: a pick is only good with the row the search returned for it, which a reload doesn't bring back.
  const form = useForm({
    formKey: null,
    initial: { who: "", level: "view" as Level },
    rules: { who: { label: LABEL, required: true } },
    afterSuccess: "reset",
    onSubmit: ({ who, level }: { who: string; level: Level }) => {
      const p = seen.current.get(who);
      if (p) onAdd(p, level);
      window.setTimeout(() => document.getElementById(inputId)?.focus(), 0);
    },
  });
  const chosen = form.values.who || null;
  const level = form.field("level");
  const source = useCallback<PrincipalSource>(
    (q) =>
      docs()
        .principals(q, PICK_KINDS)
        .then((r) => {
          for (const p of r.items) seen.current.set(p.principal, p);
          return r.items.map(toRef);
        }),
    [],
  );
  const choose = (keys: string[]) => {
    const key = keys.at(-1) ?? "";
    form.patch(key ? { who: key, level: existing.get(key) ?? "view" } : { who: "" });
    if (key) window.setTimeout(() => addBtn.current?.focus(), 0);
  };
  const has = useCallback((p: PrincipalRef) => {
    const l = existing.get(p.key);
    return l ? `Has access · ${LEVEL_WORDS[l]}` : null;
  }, [existing]);
  // Arriving after the dialog opened (access loads): take focus only from the dialog's own Close or frame.
  useEffect(() => {
    if (!autoFocus) return;
    const now = document.activeElement as HTMLElement | null;
    if (!now || now === document.body || now.closest(".osui-modal-head") || now.getAttribute("role") === "dialog") document.getElementById(inputId)?.focus();
  }, [autoFocus, inputId]);
  return (
    <div className="dx-share-pick">
      <form {...form.formProps} className="dx-share-pick-row">
        <div className="dx-share-pick-field">
          <PeoplePicker id={inputId} label={LABEL} placeholder={LABEL} value={chosen ? [chosen] : []} onChange={choose} multiple={false} kinds={KINDS} principalSource={source} note={has} />
        </div>
        <LevelSelect id={level.id} value={level.value} onChange={level.onChange} label="Level for who you add" />
        <button ref={addBtn} type="submit" className="btn primary" disabled={!chosen}>
          Add
        </button>
      </form>
      {note && <p className="dx-share-pick-note">{note}</p>}
    </div>
  );
}
