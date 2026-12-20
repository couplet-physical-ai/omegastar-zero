// "Add people, departments, teams or roles": the app's shared picker over GET /principals, results grouped by kind,
// then a level and Add. The key sent is exactly the one the server gave; labels are only for reading.

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { type Creator, mapCreator, PeoplePicker, type PrincipalKind as PickKind, type PrincipalRef, type PrincipalSource, type SelectOption, useForm } from "../../../../ui";
import type { PersonRef } from "../../../../ui/peopleSearch";
import { departmentCreator, personCreator, teamCreator } from "../../../people/creators";
import { groupCreator, roleCreator } from "../../../access/creators";
import type { AccessRole } from "../../../access/state";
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

/** A unit made from the list, keyed as the server keys it: `department:<id>`, `team:<id>` or `group:<id>`. */
const unitRef =
  (kind: "department" | "team" | "group") =>
  (made: SelectOption): PrincipalRef => ({ key: `${kind}:${made.value}`, kind, label: made.label, detail: null, photo_url: null });

/**
 * "Add new …" at the end of the list, for each kind it offers that can be made here.
 * People makes a person, a department or a team. Access makes a group or a role.
 * Each hands back the principal as the server keys it; `made` hears about it.
 */
export function shareCreators(made: (ref: PrincipalRef) => void): Creator<PrincipalRef>[] {
  const tell = (ref: PrincipalRef) => (made(ref), ref);
  return [
    mapCreator(personCreator, (p: PersonRef) => tell({ key: `person:${p.id}`, kind: "person", label: p.name, detail: p.email, photo_url: p.photo_url })),
    mapCreator(departmentCreator, (d) => tell(unitRef("department")(d))),
    mapCreator(teamCreator, (t) => tell(unitRef("team")(t))),
    mapCreator(groupCreator, (g) => tell(unitRef("group")(g))),
    mapCreator(roleCreator, (r: AccessRole) => tell({ key: `role:${r.name.toLowerCase()}`, kind: "role", label: r.name, detail: r.description || null, photo_url: null })),
  ];
}

/** A principal made from the list, as GET /principals would have listed it. */
const fromRef = (ref: PrincipalRef): Principal => ({
  principal: ref.key,
  kind: ref.kind,
  id: ref.key.includes(":") ? ref.key.slice(ref.key.indexOf(":") + 1) : null,
  label: ref.label,
  sublabel: ref.detail ?? null,
  avatar_url: ref.photo_url ?? null,
});

export function Picker({ existing, onAdd, note, autoFocus }: PickerProps) {
  const inputId = useId();
  const addBtn = useRef<HTMLButtonElement | null>(null);
  // The level the person chose in the select. A pick without a grant keeps it; an existing grant shows its own.
  const ownLevel = useRef<Level>("view");
  // The rows the search returned and what was made from the list: a pick is sent as one of them.
  const [seen] = useState(() => new Map<string, Principal>());
  // No draft: a pick is only good with the row the search returned for it, which a reload doesn't bring back.
  const form = useForm({
    formKey: null,
    initial: { who: "", level: "view" as Level },
    rules: { who: { label: LABEL, required: true } },
    afterSuccess: "reset",
    onSubmit: ({ who, level }: { who: string; level: Level }) => {
      // The form goes back to "view" after an add, and so does the next pick.
      ownLevel.current = "view";
      const p = seen.get(who);
      if (p) onAdd(p, level);
      window.setTimeout(() => document.getElementById(inputId)?.focus(), 0);
    },
  });
  const chosen = form.values.who || null;
  const who = form.field("who");
  const level = form.field("level");
  // Made once: a new creator would be a new dialog component, and an open dialog would start over.
  const [create] = useState(() => shareCreators((ref) => seen.set(ref.key, fromRef(ref))));
  const source = useCallback<PrincipalSource>(
    (q) =>
      docs()
        .principals(q, PICK_KINDS)
        .then((r) => {
          for (const p of r.items) seen.set(p.principal, p);
          return r.items.map(toRef);
        }),
    [seen],
  );
  const choose = (keys: string[]) => {
    const key = keys.at(-1) ?? "";
    form.patch(key ? { who: key, level: existing.get(key) ?? ownLevel.current } : { who: "" });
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
          <PeoplePicker
            id={inputId}
            label={LABEL}
            placeholder={LABEL}
            value={chosen ? [chosen] : []}
            onChange={choose}
            multiple={false}
            kinds={KINDS}
            principalSource={source}
            note={has}
            createPrincipals={create}
            required={who.required}
            invalid={Boolean(who.error)}
          />
        </div>
        <LevelSelect
          id={level.id}
          value={level.value}
          onChange={(l) => {
            ownLevel.current = l;
            level.onChange(l);
          }}
          label="Level for who you add"
        />
        <button ref={addBtn} type="submit" className="btn primary" disabled={!chosen}>
          Add
        </button>
      </form>
      {note && <p className="dx-share-pick-note">{note}</p>}
    </div>
  );
}
