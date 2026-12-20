import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";

import { Input, Spinner } from "../../ui";
import { menuKey } from "../../ui/people";
import { PEOPLE_DEBOUNCE_MS } from "../../ui/peopleSearch";
import "../../ui/people.css";
import { crm, personName, type Company, type Person } from "./api";

/** Rows the picker asks the server for; a long list is reached by typing more. */
export const PICKER_LIMIT = 20;

type PickKind = "companies" | "people";

interface Option {
  id: string;
  name: string;
  detail: string;
}

const optionOf = (kind: PickKind, r: Company | Person): Option =>
  kind === "companies"
    ? { id: r.id, name: (r as Company).name || "Unnamed company", detail: (r as Company).domain ?? "" }
    : { id: r.id, name: personName(r as Person) || "Unnamed person", detail: (r as Person).email ?? "" };

/** Names read by id this session, so reopening a record does not ask again. */
const known = new Map<string, string>();

/** The name of the record `id`: `hint` when the record carried it, else one read of that record. */
function useName(kind: PickKind, id: string, hint: string | null | undefined): string {
  const [read, setRead] = useState<{ id: string; name: string } | null>(null);
  const need = id !== "" && hint === undefined && !known.has(`${kind}:${id}`);
  useEffect(() => {
    if (!need) return undefined;
    let live = true;
    crm.get(kind, id).then(
      (r) => {
        const name = optionOf(kind, r as Company | Person).name;
        known.set(`${kind}:${id}`, name);
        if (live) setRead({ id, name });
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [kind, id, need]);
  if (!id) return "";
  if (hint !== undefined) return hint ?? "";
  return known.get(`${kind}:${id}`) ?? (read?.id === id ? read.name : "");
}

export interface RecordPickerProps {
  kind: PickKind;
  label: string;
  /** The chosen record's id; empty for none. */
  value: string;
  onChange: (id: string) => void;
}

/**
 * Picks a company or a person: a combobox that asks the server for the 20 best matches of what is typed,
 * never the whole list. "None" clears it. Keys are those of the shared people lists.
 */
export function RecordPicker({ kind, label, value, onChange }: RecordPickerProps) {
  const id = useId();
  const listId = `${id}-list`;
  const box = useRef<HTMLDivElement>(null);
  const [picked, setPicked] = useState<{ id: string; name: string } | null>(null);
  const current = useName(kind, value, picked && picked.id === value ? picked.name : undefined);
  const [text, setText] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [found, setFound] = useState<{ q: string; options: Option[]; failed: boolean } | null>(null);
  const q = (text ?? "").trim();
  const noun = kind === "companies" ? "companies" : "people";

  useEffect(() => {
    if (!open) return undefined;
    let live = true;
    const timer = window.setTimeout(
      () => {
        crm.list(kind, { q: q || undefined, limit: PICKER_LIMIT }).then(
          (page) => live && setFound({ q, options: (page.items as (Company | Person)[]).map((r) => optionOf(kind, r)), failed: false }),
          () => live && setFound({ q, options: [], failed: true }),
        );
      },
      q ? PEOPLE_DEBOUNCE_MS : 0,
    );
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [open, q, kind]);

  const fresh = found && found.q === q ? found : null;
  const rows: (Option | null)[] = [null, ...(fresh?.options ?? [])];

  function close() {
    setOpen(false);
    setText(null);
  }
  function pick(index: number) {
    const row = rows[index];
    if (row === undefined) return;
    if (row) {
      known.set(`${kind}:${row.id}`, row.name);
      setPicked({ id: row.id, name: row.name });
    }
    onChange(row ? row.id : "");
    close();
  }
  function onKey(event: KeyboardEvent<HTMLInputElement>) {
    if (!open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setOpen(true);
        setActive(0);
      }
      return;
    }
    const action = menuKey(event.key, active, rows.length);
    if (!action) return;
    if ("move" in action) {
      event.preventDefault();
      setActive(action.move);
    } else if ("pick" in action) {
      // Tab leaves the field; it picks only when a row was chosen with the arrows or the text is a search.
      if (event.key === "Tab" && !q) return close();
      event.preventDefault();
      pick(action.pick);
    } else {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  }

  let status: string | null = null;
  if (fresh?.failed) status = `Could not search ${noun}. Try again in a moment.`;
  else if (!fresh) status = "Searching…";
  else if (fresh.options.length === 0) status = q ? `Nothing matches “${q}”.` : `No ${noun} yet.`;

  return (
    <div
      ref={box}
      className="crm-picker"
      onBlur={(event) => {
        if (!box.current?.contains(event.relatedTarget as Node | null)) close();
      }}
    >
      <Input
        role="combobox"
        aria-label={label}
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-${active}` : undefined}
        autoComplete="off"
        placeholder={`Search ${noun}`}
        value={text ?? current}
        onFocus={(event) => {
          event.target.select();
          setOpen(true);
          setActive(0);
        }}
        onClick={() => setOpen(true)}
        onChange={(event) => {
          setText(event.target.value);
          setOpen(true);
          setActive(0);
        }}
        onKeyDown={onKey}
      />
      {open ? (
        <div className="ui-people-menu ui-people-menu--below crm-picker__menu">
          <ul className="ui-people-menu__list" role="listbox" id={listId} aria-label={`Matching ${noun}`}>
            {rows.map((row, index) => (
              <li
                key={row ? row.id : "none"}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={index === active}
                className="ui-people-menu__option"
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => index !== active && setActive(index)}
                onClick={() => pick(index)}
              >
                <span className="ui-people-menu__text">
                  <span className="ui-people-menu__name">{row ? row.name : "None"}</span>
                  {row?.detail ? <span className="ui-people-menu__detail">{row.detail}</span> : null}
                </span>
              </li>
            ))}
          </ul>
          {status ? (
            <div className="ui-people-menu__status" role="status">
              {!fresh ? <Spinner size={11} label="Searching" /> : null} {status}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
