// The switcher's list: a find field, your personal space, Starred spaces, then team spaces (name and a quiet key),
// then Add new space (for people who may create one). Arrows move through all of it, Return picks, Escape closes.

import { useEffect, useId, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import { Check, Plus, Search } from "lucide-react";
import type { DocSpace } from "../../data/types";
import { docsHref, docsRef, isPlainClick } from "../nav";
import { isYours, YOUR_SPACE } from "../personal";
import { prefetchTree } from "./here";
import { SpaceMark } from "./Rows";

type SpaceItem = { kind: "space"; space: DocSpace; yours: boolean };
type Item = SpaceItem | { kind: "create" };

interface Group {
  /** The visible heading, if any; `label` names the group for screen readers either way. */
  title: string | null;
  label: string;
  more?: boolean;
  /** Each item with its place in the whole list (what the arrows move through). */
  items: { item: Item; n: number }[];
}

export interface SpacePickerProps {
  /** Every space, already in switcher order (sortSpaces). */
  spaces: DocSpace[];
  current: string | null;
  /** Your personal space's key (personalKeyOf): undefined before /me is in, null when you have none. */
  mine: string | null | undefined;
  onPick(key: string): void;
  /** "Add new space…" (useCreateEntry): null for people who may not create one. `start` takes the typed words. */
  create: { label: string; start(text: string): void } | null;
}

const nameOf = (s: DocSpace, yours: boolean) => (yours ? YOUR_SPACE : s.name || "Untitled space");
const matches = (s: DocSpace, yours: boolean, q: string) => !q || [nameOf(s, yours), s.name, s.key].some((w) => w.toLowerCase().includes(q));

function groupsFor(spaces: DocSpace[], mine: string | null | undefined, q: string, create: boolean): Group[] {
  const hits = spaces.map((space): SpaceItem => ({ kind: "space", space, yours: isYours(space, mine) })).filter((it) => matches(it.space, it.yours, q));
  const of = (f: (it: SpaceItem) => boolean) => hits.filter(f);
  const raw: (Omit<Group, "items"> & { items: Item[] })[] = [
    { title: null, label: YOUR_SPACE, items: of((it) => it.yours) },
    { title: "Starred", label: "Starred", items: of((it) => !it.yours && it.space.starred) },
    { title: "Team spaces", label: "Team spaces", items: of((it) => !it.yours && !it.space.starred) },
    { title: null, label: "More", more: true, items: create ? [{ kind: "create" }] : [] },
  ];
  let n = 0;
  return raw.filter((g) => g.items.length > 0).map((g) => ({ ...g, items: g.items.map((item) => ({ item, n: n++ })) }));
}

const itemKey = (it: Item) => (it.kind === "space" ? it.space.key : it.kind);

function Option({ id, item, active, current, createLabel, onHover, onChoose }: { id: string; item: Item; active: boolean; current: boolean; createLabel: string; onHover(): void; onChoose(): void }) {
  const cls = `docs-opt${active ? " active" : ""}`;
  if (item.kind === "create") {
    return (
      <div id={id} role="option" aria-selected={false} className={cls} onMouseMove={onHover} onClick={onChoose}>
        <span className="docs-mark" style={{ width: 18, height: 18 }} aria-hidden><Plus size={12} /></span>
        <span className="docs-opt-name">{createLabel}</span>
      </div>
    );
  }
  const s = item.space;
  return (
    <a
      id={id}
      role="option"
      aria-selected={current}
      tabIndex={-1}
      href={docsHref(docsRef.space(s.key))}
      data-own-click
      className={cls}
      onMouseMove={onHover}
      onPointerEnter={() => prefetchTree(s.key)}
      onClick={(e) => {
        if (!isPlainClick(e)) return;
        e.preventDefault();
        onChoose();
      }}
    >
      <SpaceMark icon={s.icon} name={s.name} personal={s.kind === "personal"} />
      <span className="docs-opt-name">{nameOf(s, item.yours)}</span>
      <span className="docs-opt-key">{s.key}</span>
      <span className="docs-opt-check" aria-hidden>{current && <Check size={13} />}</span>
    </a>
  );
}

export function SpacePicker({ spaces, current, mine, onPick, create }: SpacePickerProps) {
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  const canCreate = !!create;
  const groups = useMemo(() => groupsFor(spaces, mine, needle, canCreate), [spaces, mine, needle, canCreate]);
  const flat = useMemo(() => groups.flatMap((g) => g.items.map((x) => x.item)), [groups]);
  const start = Math.max(0, flat.findIndex((it) => it.kind === "space" && it.space.key === current));
  const [active, setActive] = useState(start);
  const at = Math.min(active, flat.length - 1);
  const base = useId();
  const optId = (i: number) => `${base}-o${i}`;
  useEffect(() => {
    document.getElementById(optId(at))?.scrollIntoView?.({ block: "nearest" });
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  }, [at]); // eslint-disable-line react-hooks/exhaustive-deps

  const choose = (it: Item | undefined) => {
    if (!it) return;
    if (it.kind === "space") onPick(it.space.key);
    else create?.start(q.trim());
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    const n = flat.length;
    if (!n) return;
    if (e.key === "ArrowDown") setActive((at + 1) % n);
    else if (e.key === "ArrowUp") setActive((at - 1 + n) % n);
    else if (e.key === "Enter") choose(flat[at]);
    else return;
    e.preventDefault();
  };
  const spacesShown = flat.some((it) => it.kind === "space");
  const option = ({ item: it, n }: { item: Item; n: number }): ReactNode => (
    <Option key={itemKey(it)} id={optId(n)} item={it} active={n === at} current={it.kind === "space" && it.space.key === current} createLabel={create?.label ?? ""} onHover={() => setActive(n)} onChoose={() => choose(it)} />
  );
  return (
    <div className="docs-picker">
      <label className="docs-picker-find">
        <Search size={14} aria-hidden />
        <input
          data-autofocus
          role="combobox"
          aria-label="Find a space"
          aria-expanded="true"
          aria-controls={`${base}-list`}
          aria-activedescendant={flat.length ? optId(at) : undefined}
          aria-autocomplete="list"
          placeholder="Find a space"
          spellCheck={false}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
          }}
          onKeyDown={onKey}
        />
      </label>
      <div className="docs-picker-list" role="listbox" id={`${base}-list`} aria-label="Spaces">
        {!spacesShown && <p className="docs-picker-none">{needle ? `No space matches "${q.trim()}".` : create ? "No spaces yet. Add the first one." : "No spaces yet."}</p>}
        {groups.map((g) => (
          <div key={g.label} role="group" aria-label={g.label} className={g.more ? "docs-picker-group more" : "docs-picker-group"}>
            {g.title && <div className="docs-picker-label" aria-hidden>{g.title}</div>}
            {g.items.map(option)}
          </div>
        ))}
      </div>
    </div>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
