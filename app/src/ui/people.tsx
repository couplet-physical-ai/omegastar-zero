/**
 * Choosing and mentioning people: one search, one list and one set of keys everywhere.
 *
 * - `PeoplePicker` holds one or more people as chips, by id or by email. With `kinds` it holds principals
 *   (everyone, people, departments, teams, groups, roles, agents) by their keys, the list grouped by kind.
 * - `PersonSearch` is the search field alone, for "add someone" actions.
 * - `MentionInput` is a textarea where `@` mentions people; its value stores mentions as
 *   `@[Name](person:<id>)` (see `contract/mentions.md`). Below the people it offers the kinds modules add
 *   to `mentions.search`, one group per kind, stored as `@[Label](<kind>:<id>)`.
 * - `PeopleMenu` is the list they share, also used by the Docs editor.
 * - `MentionText` shows stored text with each mention as a link.
 *
 * Keys: ↑ and ↓ open the list and move through it, Enter or Tab picks, and Escape closes.
 * Backspace in an empty picker removes the last chip. With nothing typed the list offers the people picked lately.
 */
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type TextareaHTMLAttributes,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { cx } from "./controls";
import { Avatar, Kbd, Spinner } from "./feedback";
import { type CreateEntry, type CreateRow, type Creator, useCreateEntries, useCreateEntry } from "./form/create";
import { Icon, type IconName } from "./Icon";
import { type MentionHit, type MentionSource, hitPath, menuHits, rememberHits, searchMentionKinds } from "./mentionSearch";
import {
  type Mention,
  type MentionTrigger,
  type PlacedMention,
  findTrigger,
  insertMention,
  parseMentions,
  reconcileMentions,
  serializeMentions,
} from "./mentions";
import {
  type PeopleSource,
  type PersonRef,
  type PrincipalKind,
  type PrincipalRef,
  type PrincipalSource,
  PEOPLE_DEBOUNCE_MS,
  PRINCIPAL_GROUPS,
  lookupPerson,
  lookupPersonByEmail,
  recentPeople,
  rememberPerson,
  searchPeople,
  personPrincipal,
  searchPrincipals,
} from "./peopleSearch";
import "./people.css";

/** What a key does to an open list of `count` rows with row `active` highlighted. */
export type MenuAction = { move: number } | { pick: number } | { close: true } | null;

/** The list keys, shared by every people list: arrows wrap, Enter and Tab pick, Escape closes. */
export function menuKey(key: string, active: number, count: number): MenuAction {
  if (key === "ArrowDown" || key === "ArrowUp") {
    if (!count) return null;
    const step = key === "ArrowDown" ? 1 : -1;
    return { move: (active + step + count) % count };
  }
  if (key === "Enter" || key === "Tab") return count ? { pick: Math.min(active, count - 1) } : null;
  if (key === "Escape") return { close: true };
  return null;
}

export interface PeopleResults {
  people: PersonRef[];
  loading: boolean;
  failed: boolean;
  /** Nothing typed: `people` are the recent ones. */
  recent: boolean;
}

/** The people to offer for `query`: recent people while it is empty, else a debounced search. */
export function usePeopleResults(query: string, { active = true, exclude, source = searchPeople }: { active?: boolean; exclude?: ReadonlySet<string>; source?: PeopleSource } = {}): PeopleResults {
  const q = query.trim();
  const [found, setFound] = useState<{ query: string; people: PersonRef[]; failed: boolean }>({ query: "", people: [], failed: false });
  useEffect(() => {
    if (!active || !q) return undefined;
    let live = true;
    const timer = window.setTimeout(() => {
      source(q).then(
        (people) => live && setFound({ query: q, people, failed: false }),
        () => live && setFound({ query: q, people: [], failed: true }),
      );
    }, PEOPLE_DEBOUNCE_MS);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [active, q, source]);
  const keep = (person: PersonRef) => !exclude?.has(person.id) && !exclude?.has(person.email.toLowerCase());
  if (!q) return { people: active ? recentPeople().filter(keep) : [], loading: false, failed: false, recent: true };
  const current = found.query === q;
  return { people: current ? found.people.filter(keep) : [], loading: !current, failed: current && found.failed, recent: false };
}

/**
 * The hits of the modules' mention kinds for `query`, a debounced search like the people's.
 * It gives nothing while the query is empty or the search is turned off, and a failed search adds nothing.
 * It never holds the people back: the two searches run apart.
 */
export function useMentionKinds(query: string, { active = true, source = searchMentionKinds }: { active?: boolean; source?: MentionSource | null } = {}): MentionHit[] {
  const q = query.trim();
  const [found, setFound] = useState<{ query: string; hits: MentionHit[] }>({ query: "", hits: [] });
  useEffect(() => {
    if (!active || !q || !source) return undefined;
    let live = true;
    const timer = window.setTimeout(() => {
      source(q).then(
        (hits) => {
          if (!live) return;
          const shown = menuHits(hits);
          rememberHits(shown);
          setFound({ query: q, hits: shown });
        },
        () => live && setFound({ query: q, hits: [] }),
      );
    }, PEOPLE_DEBOUNCE_MS);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [active, q, source]);
  return active && q && source && found.query === q ? found.hits : [];
}

/** Marks for the modules' kinds; any other kind shows a link. */
const HIT_MARK: Readonly<Record<string, IconName>> = { file: "doc" };

export interface PeopleMenuProps {
  /** The listbox id; option ids are `<id>-<index>`. */
  id: string;
  query: string;
  results: PeopleResults;
  active: number;
  onActive: (index: number) => void;
  onPick: (person: PersonRef) => void;
  className?: string;
  style?: CSSProperties;
  /** The last row, "Add new person…", and what it does; its index is `results.people.length`. */
  create?: { label: string; onSelect: () => void };
  /**
   * Hits of the modules' mention kinds, grouped by kind, shown below the people with the kind as heading.
   * Their indexes follow the people's and the create row's.
   */
  others?: readonly MentionHit[];
  onPickOther?: (hit: MentionHit) => void;
}

/** The option id of row `index` in the list `id`, for `aria-activedescendant`. */
export const optionId = (id: string, index: number) => `${id}-${index}`;

/**
 * The list of people under a search field or at an `@`. Rows keep the focus where it is.
 * Near the bottom of a dialog or page, the list scrolls its container just enough to show itself whole.
 */
export function PeopleMenu({ id, query, results, active, onActive, onPick, className, style, create, others = [], onPickOther }: PeopleMenuProps) {
  const { people, loading, failed, recent } = results;
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    box.current?.scrollIntoView?.({ block: "nearest" });
  });
  const q = query.trim();
  let status: string | null = null;
  if (failed) status = "People could not be searched. Try again in a moment.";
  else if (!people.length && !q) status = "Type a name or email.";
  else if (!people.length && loading) status = "Searching…";
  else if (!people.length) status = `No one matches “${q}”.`;
  const first = people.length + (create ? 1 : 0);
  const groups: { kind: string; rows: { hit: MentionHit; index: number }[] }[] = [];
  for (const [offset, hit] of others.entries()) {
    const row = { hit, index: first + offset };
    const group = groups.find((known) => known.kind === hit.kind);
    if (group) group.rows.push(row);
    else groups.push({ kind: hit.kind, rows: [row] });
  }
  const statusRow = status ? (
    <div className="ui-people-menu__status" role="status">
      {status}
    </div>
  ) : null;
  // With nobody in the list, what the people search says comes before the other kinds' groups.
  const statusFirst = !first && others.length > 0;
  return (
    <div ref={box} className={cx("ui-people-menu", className)} style={style}>
      {recent && !people.length ? null : (
        <div className="ui-people-menu__head">
          <span>{recent ? "Recent" : "People"}</span>
          {loading && people.length ? <Spinner size={11} label="Searching" /> : null}
        </div>
      )}
      {statusFirst ? statusRow : null}
      {people.length || create || others.length ? (
        <ul className="ui-people-menu__list" role="listbox" id={id} aria-label={recent ? "Recent people" : "Matching people"}>
          {people.map((person, index) => (
            <li
              key={person.id}
              id={optionId(id, index)}
              role="option"
              aria-selected={index === active}
              className="ui-people-menu__option"
              onMouseDown={(event) => event.preventDefault()}
              onMouseMove={() => index !== active && onActive(index)}
              onClick={() => onPick(person)}
            >
              <Avatar name={person.name} src={person.photo_url} size={26} />
              <span className="ui-people-menu__text">
                <span className="ui-people-menu__name">{person.name}</span>
                <span className="ui-people-menu__detail">{person.title || person.email}</span>
              </span>
            </li>
          ))}
          {create ? (
            <li
              id={optionId(id, people.length)}
              role="option"
              aria-selected={people.length === active}
              className="ui-people-menu__option ui-people-menu__create"
              onMouseDown={(event) => event.preventDefault()}
              onMouseMove={() => people.length !== active && onActive(people.length)}
              onClick={create.onSelect}
            >
              <span className="ui-people-menu__create-mark" aria-hidden="true">
                <Icon name="plus" size={14} />
              </span>
              <span className="ui-people-menu__name">{create.label}</span>
            </li>
          ) : null}
          {groups.map((group) => (
            <li key={group.kind} role="group" aria-labelledby={`${id}-kind-${group.kind}`} className="ui-people-menu__group">
              <div id={`${id}-kind-${group.kind}`} className="ui-people-menu__head" aria-hidden="true">
                {group.kind}
              </div>
              {group.rows.map(({ hit, index }) => (
                <div
                  key={hit.id}
                  id={optionId(id, index)}
                  role="option"
                  aria-selected={index === active}
                  className="ui-people-menu__option"
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseMove={() => index !== active && onActive(index)}
                  onClick={() => onPickOther?.(hit)}
                >
                  <span className="ui-avatar ui-principal-mark" style={{ width: 26, height: 26 }} aria-hidden="true">
                    <Icon name={HIT_MARK[hit.kind] ?? "link"} size={14} />
                  </span>
                  <span className="ui-people-menu__text">
                    <span className="ui-people-menu__name">{hit.label}</span>
                    {hit.detail ? <span className="ui-people-menu__detail">{hit.detail}</span> : null}
                  </span>
                </div>
              ))}
            </li>
          ))}
        </ul>
      ) : null}
      {statusFirst ? null : statusRow}
      <div className="ui-people-menu__keys" aria-hidden="true">
        <span>
          <Kbd>↑</Kbd>
          <Kbd>↓</Kbd> move
        </span>
        <span>
          <Kbd>↵</Kbd> pick
        </span>
        <span>
          <Kbd>esc</Kbd> close
        </span>
      </div>
    </div>
  );
}

/** A combobox's own state: what is typed, whether the list is open, which row is highlighted. */
function useComboboxState() {
  const listId = useId();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState({ query: "", index: 0 });
  return { listId, query, setQuery, open, setOpen, highlight, setHighlight };
}

type ComboboxState = ReturnType<typeof useComboboxState>;

/** The search field's props and keys over `items`, the rows the list shows in order. */
function comboboxParts<T>(box: ComboboxState, items: readonly T[], choose: (item: T) => void, onOtherKey?: (event: KeyboardEvent<HTMLInputElement>, query: string) => void) {
  const { listId, query, open, highlight, setQuery, setOpen, setHighlight } = box;
  const count = items.length;
  const active = highlight.query === query ? Math.min(highlight.index, Math.max(0, count - 1)) : 0;
  const pick = (item: T) => {
    choose(item);
    setQuery("");
    setOpen(false);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const shown = open && (count > 0 || query.trim() !== "");
    if (!shown && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      setOpen(true);
      setHighlight({ query, index: 0 });
      return;
    }
    if (event.key === "Tab" && (!shown || !query.trim())) return;
    const action = shown ? menuKey(event.key, active, count) : null;
    if (!action) {
      if (event.key === "Escape" && query) {
        event.preventDefault();
        event.stopPropagation();
        setQuery("");
        return;
      }
      onOtherKey?.(event, query);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if ("move" in action) setHighlight({ query, index: action.move });
    else if ("pick" in action) {
      const item = items[action.pick];
      if (item !== undefined) pick(item);
    } else setOpen(false);
  };
  const expanded = open && (count > 0 || query.trim() !== "");
  const input = {
    role: "combobox" as const,
    "aria-expanded": expanded,
    "aria-controls": listId,
    "aria-autocomplete": "list" as const,
    "aria-activedescendant": expanded && count ? optionId(listId, active) : undefined,
    autoComplete: "off",
    spellCheck: false,
    value: query,
    onChange: (event: { target: { value: string } }) => {
      setQuery(event.target.value);
      setOpen(true);
    },
    onKeyDown,
    onClick: () => setOpen(true),
    onBlur: () => setOpen(false),
  };
  return { input, expanded, active, pick, onActive: (index: number) => setHighlight({ query, index }) };
}

interface ComboboxOptions {
  onPick: (person: PersonRef) => void;
  exclude?: ReadonlySet<string>;
  source?: PeopleSource;
  /** Keys the combobox leaves alone, such as Backspace in an empty picker. */
  onOtherKey?: (event: KeyboardEvent<HTMLInputElement>, query: string) => void;
  /** Ends the list with "Add new person…". */
  create?: CreateEntry;
}

/** The last row of a list that can create what it lists. */
const CREATE_ROW = Symbol("create");

/** The people search field's state and keys, shared by `PersonSearch` and `PeoplePicker`. */
function usePeopleCombobox({ onPick, exclude, source, onOtherKey, create }: ComboboxOptions) {
  const box = useComboboxState();
  const results = usePeopleResults(box.query, { active: box.open, exclude, source });
  const offer = create?.allowed ? create : undefined;
  const rows: Array<PersonRef | typeof CREATE_ROW> = offer ? [...results.people, CREATE_ROW] : results.people;
  const parts = comboboxParts(box, rows, (row) => {
    if (row === CREATE_ROW) {
      offer?.start(box.query.trim());
      return;
    }
    rememberPerson(row);
    onPick(row);
  }, onOtherKey);
  const menu = parts.expanded ? (
    <PeopleMenu
      id={box.listId}
      query={box.query}
      results={results}
      active={parts.active}
      onActive={parts.onActive}
      onPick={parts.pick}
      create={offer ? { label: offer.label, onSelect: () => parts.pick(CREATE_ROW) } : undefined}
      className="ui-people-menu--below"
    />
  ) : null;
  return { input: parts.input, menu, query: box.query };
}

export interface PersonSearchProps {
  /** Accessible name of the field. */
  label: string;
  onPick: (person: PersonRef) => void;
  id?: string;
  placeholder?: string;
  /** Ids or lowercase emails not to offer, such as people already on a list. */
  exclude?: ReadonlySet<string>;
  source?: PeopleSource;
  disabled?: boolean;
  autoFocus?: boolean;
}

/** A search field that offers people and hands the one picked to `onPick`, then clears itself. */
export function PersonSearch({ label, onPick, id, placeholder = "Search by name or email", exclude, source, disabled, autoFocus }: PersonSearchProps) {
  const { input, menu } = usePeopleCombobox({ onPick, exclude, source });
  return (
    <div className="ui-person-search">
      <div className="ui-search">
        <Icon name="search" size={14} />
        <input id={id} type="text" aria-label={label} placeholder={placeholder} disabled={disabled} autoFocus={autoFocus} {...input} />
      </div>
      {menu}
    </div>
  );
}

export interface PeoplePickerProps {
  /** The chosen people: ids, or lowercase emails with `by="email"`. */
  value: readonly string[];
  onChange: (value: string[]) => void;
  /** Accessible name of the search field. */
  label: string;
  /** Many people (the default), or one that a new pick replaces. */
  multiple?: boolean;
  /** What `value` holds. Emails suit lists that match people by email, such as audiences. */
  by?: "id" | "email";
  id?: string;
  placeholder?: string;
  /** Ids or lowercase emails not to offer, besides those already chosen. */
  exclude?: ReadonlySet<string>;
  source?: PeopleSource;
  disabled?: boolean;
  /** What a disabled picker with nobody chosen says. */
  emptyLabel?: string;
  autoFocus?: boolean;
  /** Offer principals of these kinds instead of people: `value` then holds their keys, `by` does not apply. */
  kinds?: readonly PrincipalKind[];
  /** Looks principals up; the default asks `GET /api/v1/docs/principals`. */
  principalSource?: PrincipalSource;
  /** A short note at the end of a principal's row, such as the access it already has. */
  note?: (principal: PrincipalRef) => ReactNode;
  /** Ends the list with "Add new person…" for people who may create one; the new person is picked. People only. */
  create?: Creator<PersonRef>;
  /**
   * With `kinds`: ends the list with one "Add new …" row per creator (person, department, team, role),
   * for people who may create one. What is created is picked. Turn each module's creator into one with `mapCreator`.
   */
  createPrincipals?: readonly Creator<PrincipalRef>[];
  /** The field has an error: sets `aria-invalid` on the search field. */
  invalid?: boolean;
  /** Ids of the hint and error, for the search field's `aria-describedby`. */
  describedBy?: string;
  /** The field must not be left empty: sets `aria-required` on the search field. */
  required?: boolean;
}

const keyOf = (person: PersonRef, by: "id" | "email") => (by === "email" ? person.email.toLowerCase() : person.id);

/** The chip of one chosen person, looked up once by id or email. */
function PickedPerson({ value, by, known, onRemove, disabled }: { value: string; by: "id" | "email"; known?: PersonRef; onRemove: () => void; disabled?: boolean }) {
  const [person, setPerson] = useState<PersonRef | null | undefined>(known);
  useEffect(() => {
    if (known) return undefined;
    let live = true;
    void (by === "email" ? lookupPersonByEmail(value) : lookupPerson(value)).then((found) => live && setPerson(found));
    return () => {
      live = false;
    };
  }, [value, by, known]);
  const shown = person ?? known;
  // Never an id: while the lookup runs the chip waits, and a person who left the directory is "Unknown person".
  const name = shown?.name ?? (by === "email" ? value : person === null ? "Unknown person" : "…");
  return (
    <li className="ui-person-chip" title={shown?.email ?? value}>
      <Avatar name={name} src={shown?.photo_url ?? null} size={18} />
      <span className="ui-person-chip__name">{name}</span>
      {disabled ? null : (
        <button type="button" className="ui-person-chip__remove" aria-label={`Remove ${name}`} onClick={onRemove}>
          <Icon name="close" size={12} />
        </button>
      )}
    </li>
  );
}

/** Chooses people from the directory and shows them as chips; with `kinds`, principals of those kinds. */
export function PeoplePicker(props: PeoplePickerProps) {
  return props.kinds ? <PrincipalPicker {...props} kinds={props.kinds} /> : <PersonPicker {...props} />;
}

function PersonPicker({ value, onChange, label, multiple = true, by = "id", id, placeholder, exclude, source, disabled, emptyLabel = "Nobody", autoFocus, create, invalid, describedBy, required }: PeoplePickerProps) {
  const [known, setKnown] = useState<ReadonlyMap<string, PersonRef>>(() => new Map());
  const inputRef = useRef<HTMLInputElement>(null);
  const chosen = new Set([...value, ...(exclude ?? [])]);
  const pickPerson = (person: PersonRef) => {
    const key = keyOf(person, by);
    setKnown((was) => new Map(was).set(key, person));
    if (!multiple) onChange([key]);
    else if (!value.includes(key)) onChange([...value, key]);
  };
  const entry = useCreateEntry(create, (person) => {
    rememberPerson(person);
    pickPerson(person);
  });
  const { input, menu } = usePeopleCombobox({
    exclude: multiple ? chosen : exclude,
    source,
    create: entry,
    onPick: pickPerson,
    onOtherKey: (event, query) => {
      if (event.key === "Backspace" && !query && value.length) {
        event.preventDefault();
        onChange(value.slice(0, -1));
      }
    },
  });
  const empty = value.length === 0;
  const hint = placeholder ?? (multiple ? "Add people by name or email" : "Search by name or email");
  return (
    <div className={cx("ui-people", disabled && "ui-people--disabled")} onMouseDown={(event) => {
      if (event.target === event.currentTarget) {
        event.preventDefault();
        inputRef.current?.focus();
      }
    }}>
      {empty ? null : (
        <ul className="ui-people__chips" aria-label={multiple ? "Chosen people" : "Chosen person"}>
          {value.map((key) => (
            <PickedPerson key={key} value={key} by={by} known={known.get(key)} disabled={disabled} onRemove={() => {
              onChange(value.filter((other) => other !== key));
              inputRef.current?.focus();
            }} />
          ))}
        </ul>
      )}
      {disabled && empty ? <span className="ui-people__empty">{emptyLabel}</span> : null}
      {disabled ? null : (
        <input ref={inputRef} id={id} type="text" className="ui-people__input" aria-label={label} placeholder={empty ? hint : multiple ? "Add more…" : "Change…"} autoFocus={autoFocus} aria-invalid={invalid || undefined} aria-describedby={describedBy} aria-required={required || undefined} {...input} />
      )}
      {menu}
      {entry.dialog}
    </div>
  );
}

export interface PrincipalResults {
  /** In the order the list shows them: grouped by kind, each kind in the order the source gave. */
  items: PrincipalRef[];
  loading: boolean;
  failed: boolean;
}

/** The principals of `kinds` to offer for `query`, a debounced search; nothing while it is empty. */
export function usePrincipalResults(query: string, { active = true, kinds, exclude, source = searchPrincipals }: { active?: boolean; kinds: readonly PrincipalKind[]; exclude?: ReadonlySet<string>; source?: PrincipalSource }): PrincipalResults {
  const q = query.trim();
  const wanted = kinds.join(",");
  const asked = `${wanted}\n${q}`;
  const [found, setFound] = useState<{ asked: string; items: PrincipalRef[]; failed: boolean }>({ asked: "", items: [], failed: false });
  useEffect(() => {
    if (!active || !q) return undefined;
    let live = true;
    const timer = window.setTimeout(() => {
      source(q, wanted.split(",") as PrincipalKind[]).then(
        (items) => live && setFound({ asked, items, failed: false }),
        () => live && setFound({ asked, items: [], failed: true }),
      );
    }, PEOPLE_DEBOUNCE_MS);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [active, q, wanted, asked, source]);
  if (!q || !active) return { items: [], loading: false, failed: false };
  const current = found.asked === asked;
  const seen = new Set<string>();
  const kept = (current ? found.items : []).filter((principal) => {
    if (seen.has(principal.key) || exclude?.has(principal.key) || !kinds.includes(principal.kind)) return false;
    seen.add(principal.key);
    return true;
  });
  const items = PRINCIPAL_GROUPS.flatMap((group) => kept.filter((principal) => principal.kind === group.kind));
  return { items, loading: !current, failed: current && found.failed };
}

const KIND_ICON: Partial<Record<PrincipalKind, "globe" | "people" | "shield">> = {
  everyone: "globe",
  department: "people",
  team: "people",
  group: "people",
  role: "shield",
};

const kindOfKey = (key: string): PrincipalKind => {
  const kind = key === "everyone" ? "everyone" : key.slice(0, key.indexOf(":"));
  return PRINCIPAL_GROUPS.find((group) => group.kind === kind)?.kind ?? "group";
};

/** A principal's avatar: a person's or agent's photo or initials, a sign for everyone, groups and roles. */
function PrincipalMark({ principal, size }: { principal: Pick<PrincipalRef, "kind" | "label" | "photo_url">; size: number }) {
  const icon = KIND_ICON[principal.kind];
  if (!icon) return <Avatar name={principal.label} src={principal.photo_url ?? null} size={size} />;
  return (
    <span className="ui-avatar ui-principal-mark" style={{ width: size, height: size }} aria-hidden="true">
      <Icon name={icon} size={Math.round(size * 0.55)} />
    </span>
  );
}

export interface PrincipalMenuProps {
  /** The listbox id; option ids are `<id>-<index>`, group headings `<id>-<kind>`. */
  id: string;
  query: string;
  results: PrincipalResults;
  active: number;
  onActive: (index: number) => void;
  onPick: (principal: PrincipalRef) => void;
  /** A short note at the end of a row. */
  note?: (principal: PrincipalRef) => ReactNode;
  className?: string;
  /** The "Add new …" rows at the end; the first one's index is `results.items.length`. */
  create?: readonly { label: string; onSelect: () => void }[];
}

/** The list of principals under a search field, one labelled group per kind. Rows keep the focus where it is. */
export function PrincipalMenu({ id, query, results, active, onActive, onPick, note, className, create = [] }: PrincipalMenuProps) {
  const { items, loading, failed } = results;
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    box.current?.scrollIntoView?.({ block: "nearest" });
  });
  const q = query.trim();
  let status: string | null = null;
  if (failed) status = "Nothing could be searched. Try again in a moment.";
  else if (!items.length && !q) status = "Type a name, an email, a team or a role.";
  else if (!items.length && loading) status = "Searching…";
  else if (!items.length) status = `Nothing matches “${q}”.`;
  const groups = PRINCIPAL_GROUPS.map((group) => ({ ...group, rows: items.flatMap((principal, index) => (principal.kind === group.kind ? [{ principal, index }] : [])) })).filter((group) => group.rows.length);
  return (
    <div ref={box} className={cx("ui-people-menu", className)}>
      {items.length || create.length ? (
        <div className="ui-people-menu__list" role="listbox" id={id} aria-label="Matches" aria-busy={loading || undefined}>
          {groups.map((group) => (
            <div key={group.kind} role="group" aria-labelledby={`${id}-${group.kind}`} className="ui-people-menu__group">
              <div id={`${id}-${group.kind}`} className="ui-people-menu__head" aria-hidden="true">
                {group.title}
              </div>
              {group.rows.map(({ principal, index }) => {
                const extra = note?.(principal);
                return (
                  <div
                    key={principal.key}
                    id={optionId(id, index)}
                    role="option"
                    aria-selected={index === active}
                    className="ui-people-menu__option"
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseMove={() => index !== active && onActive(index)}
                    onClick={() => onPick(principal)}
                  >
                    <PrincipalMark principal={principal} size={26} />
                    <span className="ui-people-menu__text">
                      <span className="ui-people-menu__name">{principal.label}</span>
                      {principal.detail ? <span className="ui-people-menu__detail">{principal.detail}</span> : null}
                    </span>
                    {extra ? <span className="ui-people-menu__note">{extra}</span> : null}
                  </div>
                );
              })}
            </div>
          ))}
          {create.map((row, offset) => {
            const index = items.length + offset;
            return (
              <div
                key={row.label}
                id={optionId(id, index)}
                role="option"
                aria-selected={index === active}
                className="ui-people-menu__option ui-people-menu__create"
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => index !== active && onActive(index)}
                onClick={row.onSelect}
              >
                <span className="ui-people-menu__create-mark" aria-hidden="true">
                  <Icon name="plus" size={14} />
                </span>
                <span className="ui-people-menu__name">{row.label}</span>
              </div>
            );
          })}
        </div>
      ) : null}
      {status ? (
        <div className="ui-people-menu__status" role="status">
          {status}
        </div>
      ) : null}
      <div className="ui-people-menu__keys" aria-hidden="true">
        <span>
          <Kbd>↑</Kbd>
          <Kbd>↓</Kbd> move
        </span>
        <span>
          <Kbd>↵</Kbd> pick
        </span>
        <span>
          <Kbd>esc</Kbd> close
        </span>
      </div>
    </div>
  );
}

/** The chip of one chosen principal: as picked here, else a person looked up by id, else its key. */
function PickedPrincipal({ value, known, onRemove, disabled }: { value: string; known?: PrincipalRef; onRemove: () => void; disabled?: boolean }) {
  const personId = !known && value.startsWith("person:") ? value.slice("person:".length) : null;
  const [person, setPerson] = useState<PersonRef | null>(null);
  useEffect(() => {
    if (!personId) return undefined;
    let live = true;
    void lookupPerson(personId).then((found) => live && setPerson(found));
    return () => {
      live = false;
    };
  }, [personId]);
  const fallback: PrincipalRef = value === "everyone" ? { key: value, kind: "everyone", label: "Everyone" } : { key: value, kind: kindOfKey(value), label: value };
  const shown = known ?? (person ? personPrincipal(person) : fallback);
  return (
    <li className="ui-person-chip" title={shown.detail ?? shown.label}>
      <PrincipalMark principal={shown} size={18} />
      <span className="ui-person-chip__name">{shown.label}</span>
      {disabled ? null : (
        <button type="button" className="ui-person-chip__remove" aria-label={`Remove ${shown.label}`} onClick={onRemove}>
          <Icon name="close" size={12} />
        </button>
      )}
    </li>
  );
}

/** `PeoplePicker` with `kinds`: principals by key, the list grouped by kind. */
function PrincipalPicker({ value, onChange, label, multiple = true, id, placeholder, exclude, kinds, principalSource, note, disabled, emptyLabel = "Nobody", autoFocus, invalid, describedBy, required, createPrincipals }: PeoplePickerProps & { kinds: readonly PrincipalKind[] }) {
  const [known, setKnown] = useState<ReadonlyMap<string, PrincipalRef>>(() => new Map());
  const inputRef = useRef<HTMLInputElement>(null);
  const box = useComboboxState();
  const chosen = new Set([...value, ...(exclude ?? [])]);
  const results = usePrincipalResults(box.query, { active: box.open, kinds, exclude: multiple ? chosen : exclude, source: principalSource });
  const take = (principal: PrincipalRef) => {
    setKnown((was) => new Map(was).set(principal.key, principal));
    if (!multiple) onChange([principal.key]);
    else if (!value.includes(principal.key)) onChange([...value, principal.key]);
  };
  const entries = useCreateEntries(createPrincipals, (principal) => {
    take(principal);
    inputRef.current?.focus();
  });
  const offered: CreateRow[] = entries.rows.filter((row) => row.allowed);
  const rows: Array<PrincipalRef | CreateRow> = [...results.items, ...offered];
  const parts = comboboxParts(box, rows, (row: PrincipalRef | CreateRow) => {
    if ("start" in row) {
      row.start(box.query.trim());
      return;
    }
    take(row);
  }, (event, query) => {
    if (event.key === "Backspace" && !query && value.length) {
      event.preventDefault();
      onChange(value.slice(0, -1));
    }
  });
  const { expanded } = parts;
  const { query, setOpen, setQuery } = box;
  // In a dialog that closes on Escape: the first Escape closes the list and clears the field, here, before the dialog hears it.
  useEffect(() => {
    const element = inputRef.current;
    if (!element) return undefined;
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || (!expanded && !query)) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      setQuery("");
    };
    element.addEventListener("keydown", onEscape);
    return () => element.removeEventListener("keydown", onEscape);
  }, [expanded, query, setOpen, setQuery]);
  const empty = value.length === 0;
  const hint = placeholder ?? "Add people, teams or roles";
  return (
    <div className={cx("ui-people", disabled && "ui-people--disabled")} onMouseDown={(event) => {
      if (event.target === event.currentTarget) {
        event.preventDefault();
        inputRef.current?.focus();
      }
    }}>
      {empty ? null : (
        <ul className="ui-people__chips" aria-label={multiple ? "Chosen" : "Chosen one"}>
          {value.map((key) => (
            <PickedPrincipal key={key} value={key} known={known.get(key)} disabled={disabled} onRemove={() => {
              onChange(value.filter((other) => other !== key));
              inputRef.current?.focus();
            }} />
          ))}
        </ul>
      )}
      {disabled && empty ? <span className="ui-people__empty">{emptyLabel}</span> : null}
      {disabled ? null : (
        <input ref={inputRef} id={id} type="text" className="ui-people__input" aria-label={label} placeholder={empty ? hint : multiple ? "Add more…" : "Change…"} autoFocus={autoFocus} aria-invalid={invalid || undefined} aria-describedby={describedBy} aria-required={required || undefined} {...parts.input} />
      )}
      {expanded ? (
        <PrincipalMenu
          id={box.listId}
          query={box.query}
          results={results}
          active={parts.active}
          onActive={parts.onActive}
          onPick={parts.pick}
          note={note}
          create={offered.map((row) => ({ label: row.label, onSelect: () => parts.pick(row) }))}
          className="ui-people-menu--below"
        />
      ) : null}
      {entries.dialog}
    </div>
  );
}

const MIRRORED = [
  "box-sizing", "width", "border-top-width", "border-right-width", "border-bottom-width", "border-left-width",
  "padding-top", "padding-right", "padding-bottom", "padding-left", "font-family", "font-size", "font-weight",
  "font-style", "line-height", "letter-spacing", "word-spacing", "text-transform", "text-indent", "tab-size",
];

/** Where character `index` of `area` sits, relative to the textarea's top-left corner. */
export function caretPoint(area: HTMLTextAreaElement, index: number): { top: number; left: number; height: number } {
  const style = getComputedStyle(area);
  const mirror = document.createElement("div");
  for (const name of MIRRORED) mirror.style.setProperty(name, style.getPropertyValue(name));
  Object.assign(mirror.style, { position: "absolute", top: "0", left: "-9999px", visibility: "hidden", whiteSpace: "pre-wrap", overflowWrap: "break-word" });
  mirror.textContent = area.value.slice(0, index);
  const mark = document.createElement("span");
  mark.textContent = area.value.slice(index, index + 1) || ".";
  mirror.append(mark);
  document.body.append(mirror);
  const height = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.5 || 20;
  const point = { top: mark.offsetTop - area.scrollTop, left: mark.offsetLeft - area.scrollLeft, height };
  mirror.remove();
  return point;
}

/** The text of a mention input with each mention marked, drawn behind the textarea. */
function Backdrop({ text, mentions }: { text: string; mentions: readonly PlacedMention[] }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const mention of mentions) {
    parts.push(text.slice(last, mention.start));
    parts.push(<mark key={mention.start}>{text.slice(mention.start, mention.end)}</mark>);
    last = mention.end;
  }
  parts.push(`${text.slice(last)}\u200b`);
  return <>{parts}</>;
}

export interface MentionInputProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange" | "defaultValue"> {
  /** The stored text, with mentions as `@[Name](person:<id>)`. */
  value: string;
  onChange: (value: string) => void;
  source?: PeopleSource;
  /**
   * Looks up the kinds modules add to `mentions.search`, offered below the people; null offers people only.
   * The default asks `GET /api/v1/mentions/search`.
   */
  kindSource?: MentionSource | null;
}

const MENU_WIDTH = 320;
const MENU_ROOM = 300;

/** A textarea where typing `@` offers people; picking one puts a mention in the text. */
export function MentionInput({ value, onChange, source, kindSource, className, onKeyDown, onSelect, onScroll, onBlur, ...rest }: MentionInputProps) {
  const area = useRef<HTMLTextAreaElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [shown, setShown] = useState(() => ({ markup: value, ...parseMentions(value) }));
  let current = shown;
  if (value !== shown.markup) {
    current = { markup: value, ...parseMentions(value) };
    setShown(current);
  }
  const [trigger, setTrigger] = useState<MentionTrigger | null>(null);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [highlight, setHighlight] = useState({ query: "", index: 0 });
  const [place, setPlace] = useState<CSSProperties | null>(null);
  const caret = useRef<number | null>(null);
  const open = trigger !== null && trigger.start !== dismissed;
  const query = trigger?.query ?? "";
  const results = usePeopleResults(query, { active: open, source });
  const others = useMentionKinds(query, { active: open, source: kindSource });
  const count = results.people.length + others.length;
  const active = highlight.query === query ? Math.min(highlight.index, Math.max(0, count - 1)) : 0;

  useLayoutEffect(() => {
    const element = area.current;
    if (caret.current === null || !element) return;
    element.focus();
    element.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  });

  const locate = (text: string, at: number, mentions: readonly PlacedMention[]) => {
    const element = area.current;
    const found = findTrigger(text, at, mentions);
    setTrigger(found);
    if (dismissed !== null && found?.start !== dismissed) setDismissed(null);
    if (!found || !element) return;
    const point = caretPoint(element, found.start);
    const width = Math.min(MENU_WIDTH, element.clientWidth);
    const left = Math.max(0, Math.min(point.left, element.clientWidth - width));
    const box = element.getBoundingClientRect();
    const below = point.top + point.height + 4;
    const up = box.top + below + MENU_ROOM > window.innerHeight && box.top + point.top > MENU_ROOM;
    setPlace(up ? { left, width, bottom: element.offsetHeight - point.top + 4 } : { left, width, top: below });
  };

  const commit = (text: string, mentions: PlacedMention[]) => {
    const markup = serializeMentions(text, mentions);
    setShown({ markup, text, mentions });
    if (markup !== value) onChange(markup);
  };

  const putMention = (mention: Mention) => {
    const element = area.current;
    if (!trigger || !element) return;
    const next = insertMention(current.text, current.mentions, trigger, element.selectionStart, mention);
    commit(next.text, next.mentions);
    caret.current = next.caret;
    setTrigger(null);
  };

  const pick = (person: PersonRef) => {
    if (!trigger || !area.current) return;
    rememberPerson(person);
    putMention({ kind: "person", id: person.id, label: person.name });
  };

  const pickOther = (hit: MentionHit) => putMention({ kind: hit.kind, id: hit.id, label: hit.label });

  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const element = event.currentTarget;
    if (open && (count > 0 || event.key === "Escape")) {
      const action = menuKey(event.key, active, count);
      if (action) {
        event.preventDefault();
        event.stopPropagation();
        if ("move" in action) setHighlight({ query, index: action.move });
        else if ("pick" in action) {
          const person = results.people[action.pick];
          const other = others[action.pick - results.people.length];
          if (person) pick(person);
          else if (other) pickOther(other);
        } else if (trigger) setDismissed(trigger.start);
        return;
      }
    }
    if (event.key === "Backspace" && element.selectionStart === element.selectionEnd) {
      const at = element.selectionStart;
      const mention = current.mentions.find((placed) => placed.end === at);
      if (mention) {
        event.preventDefault();
        const text = current.text.slice(0, mention.start) + current.text.slice(mention.end);
        commit(text, reconcileMentions(current.text, text, current.mentions, mention.start));
        caret.current = mention.start;
        setTrigger(null);
        return;
      }
    }
    onKeyDown?.(event);
  };

  return (
    <div className="ui-mention-input">
      <div className="ui-mention-input__backdrop" ref={backdrop} aria-hidden="true">
        <Backdrop text={current.text} mentions={current.mentions} />
      </div>
      <textarea
        {...rest}
        ref={area}
        className={cx("ui-textarea", className)}
        value={current.text}
        aria-autocomplete="list"
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && count ? optionId(listId, active) : undefined}
        onChange={(event) => {
          const element = event.currentTarget;
          const text = element.value;
          const mentions = reconcileMentions(current.text, text, current.mentions, element.selectionStart);
          commit(text, mentions);
          locate(text, element.selectionStart, mentions);
        }}
        onSelect={(event) => {
          const element = event.currentTarget;
          if (element.selectionStart === element.selectionEnd) locate(element.value, element.selectionStart, current.mentions);
          else setTrigger(null);
          onSelect?.(event);
        }}
        onScroll={(event) => {
          if (backdrop.current) backdrop.current.scrollTop = event.currentTarget.scrollTop;
          onScroll?.(event);
        }}
        onBlur={(event) => {
          setTrigger(null);
          onBlur?.(event);
        }}
        onKeyDown={keys}
      />
      {open && place ? (
        <PeopleMenu id={listId} query={query} results={results} active={active} onActive={(index) => setHighlight({ query, index })} onPick={pick} others={others} onPickOther={pickOther} style={place} className="ui-people-menu--at" />
      ) : null}
    </div>
  );
}

/**
 * Where a mention leads in the app: a person's profile, a page, a task or a Drive item.
 * Another module's kind leads where a search hit on this page load said it does.
 * Null for kinds the app cannot open.
 */
export function mentionPath(mention: Mention): string | null {
  const id = encodeURIComponent(mention.id);
  if (mention.kind === "person") return `/people/${id}`;
  if (mention.kind === "doc") return `/docs/pages/${id}`;
  if (mention.kind === "task") return `/tasks/${id}`;
  const found = hitPath(mention);
  if (found) return found;
  // A Drive item's mention id writes the engine's `$` and `!` as `--s` and `--n` (contract/mentions.md).
  if (mention.kind === "file") return `/drive/items/${encodeURIComponent(mention.id.replaceAll("--s", "$").replaceAll("--n", "!"))}`;
  return null;
}

export interface MentionTextProps {
  /** Stored text, with mentions as `@[Label](kind:id)`. */
  text: string;
  /** Takes plain clicks for in-app navigation; a click with a modifier key stays a browser link. */
  onOpen?: (path: string) => void;
}

/** Stored text as people read it: each mention is `@Name`, a link to the person or object. */
export function MentionText({ text, onOpen }: MentionTextProps) {
  const { text: shown, mentions } = parseMentions(text);
  const parts: ReactNode[] = [];
  let last = 0;
  for (const mention of mentions) {
    parts.push(shown.slice(last, mention.start));
    const path = mentionPath(mention);
    const label = `@${mention.label}`;
    parts.push(
      path ? (
        <a
          key={mention.start}
          className="ui-mention"
          href={path}
          onClick={(event) => {
            if (!onOpen || event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
            event.preventDefault();
            onOpen(path);
          }}
        >
          {label}
        </a>
      ) : (
        <span key={mention.start} className="ui-mention">
          {label}
        </span>
      ),
    );
    last = mention.end;
  }
  parts.push(shown.slice(last));
  return <>{parts}</>;
}
