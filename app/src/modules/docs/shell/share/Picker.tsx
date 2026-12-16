// "Add people, departments, teams or roles": the app's shared picker over GET /principals, results grouped by kind,
// then a level and Add. The key sent is exactly the one the server gave; labels are only for reading.

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { PeoplePicker, type PrincipalKind as PickKind, type PrincipalRef, type PrincipalSource } from "../../../../ui";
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
  const [chosen, setChosen] = useState<string | null>(null);
  const [level, setLevel] = useState<Level>("view");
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
    const key = keys.at(-1) ?? null;
    setChosen(key);
    if (key) {
      setLevel(existing.get(key) ?? "view");
      window.setTimeout(() => addBtn.current?.focus(), 0);
    }
  };
  const add = () => {
    const p = chosen ? seen.current.get(chosen) : undefined;
    if (!p) return;
    onAdd(p, level);
    setChosen(null);
    window.setTimeout(() => document.getElementById(inputId)?.focus(), 0);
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
      <form
        className="dx-share-pick-row"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <div className="dx-share-pick-field">
          <PeoplePicker id={inputId} label={LABEL} placeholder={LABEL} value={chosen ? [chosen] : []} onChange={choose} multiple={false} kinds={KINDS} principalSource={source} note={has} />
        </div>
        <LevelSelect value={level} onChange={setLevel} label="Level for who you add" />
        <button ref={addBtn} type="submit" className="btn primary" disabled={!chosen}>
          Add
        </button>
      </form>
      {note && <p className="dx-share-pick-note">{note}</p>}
    </div>
  );
}
