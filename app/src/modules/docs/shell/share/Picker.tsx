// "Add people, departments, teams or roles": a combobox over GET /principals (debounced), results grouped by kind,
// then a level and Add. The key sent is exactly the one the server gave; labels are only for reading.

import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as KeyEvent } from "react";
import { X } from "lucide-react";
import { asConnectError } from "../../host/connect";
import { useDocsQuery } from "../../data/hooks";
import { paths } from "../../data/client";
import { docs } from "../../data/store";
import type { Level, Principal, PrincipalKind } from "../../data/types";
import { LEVEL_WORDS, isGroup, peopleCount, principalLabel } from "./summary";
import { refusal } from "./access";
import { LevelSelect, Mark, RefusalLine } from "./parts";

export const PICK_KINDS = "person,department,team,group,role";
const DEBOUNCE_MS = 150;
const GROUPS: { kind: PrincipalKind; title: string }[] = [
  { kind: "everyone", title: "Everyone" },
  { kind: "person", title: "People" },
  { kind: "department", title: "Departments" },
  { kind: "team", title: "Teams" },
  { kind: "group", title: "Groups" },
  { kind: "role", title: "Roles" },
  { kind: "agent", title: "Agents" },
];

export interface PickerProps {
  /** Who already has access and at what level (by key). */
  existing: ReadonlyMap<string, Level>;
  onAdd(p: Principal, level: Level): void;
  /** A line under the field: what adding does here. */
  note?: string;
  autoFocus?: boolean;
}

function useDebounced(v: string, ms: number) {
  const [d, setD] = useState(v);
  useEffect(() => {
    const t = window.setTimeout(() => setD(v), ms);
    return () => window.clearTimeout(t);
  }, [v, ms]);
  return d;
}

function useResults(q: string) {
  const term = useDebounced(q.trim(), DEBOUNCE_MS);
  const key = term ? paths.principals(term, PICK_KINDS) : null;
  const r = useDocsQuery<{ items: Principal[] }>(key, () => docs().principals(term, PICK_KINDS), { maxAgeMs: 60_000 });
  const ordered = useMemo(() => GROUPS.flatMap((g) => (r.data?.items ?? []).filter((p) => p.kind === g.kind)), [r.data]);
  return { term, items: key ? ordered : [], loading: !!key && r.loading, error: r.error, settled: term === q.trim() };
}

export function Picker({ existing, onAdd, note, autoFocus }: PickerProps) {
  const id = useId();
  const input = useRef<HTMLInputElement | null>(null);
  const addBtn = useRef<HTMLButtonElement | null>(null);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [chosen, setChosen] = useState<Principal | null>(null);
  const [level, setLevel] = useState<Level>("view");
  const res = useResults(q);
  const open = !chosen && q.trim().length > 0;
  const items = res.items;
  // oxlint-disable-next-line react/exhaustive-effect-dependencies, react/set-state-in-effect -- dependencies chosen on purpose, as in the Folio source; resets local state when its input changes, as in the Folio source
  useEffect(() => setActive(0), [res.term]);

  const choose = useCallback(
    (p: Principal) => {
      setChosen(p);
      setLevel(existing.get(p.principal) ?? "view");
      setQ("");
    },
    [existing],
  );
  const clear = () => {
    setChosen(null);
    window.setTimeout(() => input.current?.focus(), 0);
  };
  const add = () => {
    if (!chosen) return;
    onAdd(chosen, level);
    clear();
  };
  useEffect(() => {
    if (chosen) addBtn.current?.focus();
  }, [chosen]);
  // Arriving after the dialog opened (access loads): take focus only from the dialog's own Close or frame.
  useEffect(() => {
    if (!autoFocus) return;
    const now = document.activeElement as HTMLElement | null;
    if (!now || now === document.body || now.closest(".osui-modal-head") || now.getAttribute("role") === "dialog") input.current?.focus();
  }, [autoFocus]);
  // Native, so Escape first closes the results and only a second one reaches the dialog.
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && el.value) {
        e.stopPropagation();
        setQ("");
      }
    };
    el.addEventListener("keydown", key);
    return () => el.removeEventListener("keydown", key);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  }, [chosen]);

  const onKey = (e: KeyEvent<HTMLInputElement>) => {
    if (!items.length) return;
    const move: Record<string, number> = { ArrowDown: active + 1, ArrowUp: active - 1, Home: 0, End: items.length - 1 };
    if (e.key in move) {
      e.preventDefault();
      setActive(Math.max(0, Math.min(items.length - 1, move[e.key] ?? 0)));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (items[active]) choose(items[active]);
    }
  };

  return (
    <div className="dx-pick">
      <form
        className="dx-pick-row"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        {chosen ? (
          <Chosen p={chosen} onClear={clear} />
        ) : (
          <input
            ref={input}
            data-autofocus
            className="field dx-pick-input"
            role="combobox"
            aria-label="Add people, departments, teams or roles"
            aria-expanded={open}
            aria-controls={`${id}-list`}
            aria-autocomplete="list"
            aria-activedescendant={open && items[active] ? `${id}-o${active}` : undefined}
            placeholder="Add people, departments, teams or roles"
            autoComplete="off"
            spellCheck={false}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onKey}
          />
        )}
        <LevelSelect value={level} onChange={setLevel} label="Level for who you add" />
        <button ref={addBtn} type="submit" className="btn primary" disabled={!chosen}>
          Add
        </button>
      </form>
      {note && <p className="dx-pick-note">{note}</p>}
      {open && <Results id={id} res={res} q={q} active={active} existing={existing} onHover={setActive} onChoose={choose} />}
    </div>
  );
}

function Chosen({ p, onClear }: { p: Principal; onClear(): void }) {
  const name = principalLabel(p);
  return (
    <span className="dx-pick-chip">
      <Mark kind={p.kind} label={name} email={p.sublabel} avatar={p.avatar_url} size={20} />
      <span className="dx-pick-chip-name" title={name}>
        {name}
      </span>
      <button type="button" className="btn ghost icon dx-pick-chip-x" aria-label={`Don't add ${name}`} onClick={onClear}>
        <X aria-hidden />
      </button>
    </span>
  );
}

interface ResultsProps {
  id: string;
  res: ReturnType<typeof useResults>;
  q: string;
  active: number;
  existing: ReadonlyMap<string, Level>;
  onHover(i: number): void;
  onChoose(p: Principal): void;
}

function Results({ id, res, q, active, existing, onHover, onChoose }: ResultsProps) {
  const groups = GROUPS.map((g) => ({ ...g, rows: res.items.map((p, i) => ({ p, i })).filter((x) => x.p.kind === g.kind) })).filter((g) => g.rows.length);
  return (
    <div className="dx-pick-list" role="listbox" id={`${id}-list`} aria-label="Matches">
      {res.error && !res.items.length && <RefusalLine refusal={pickRefusal(res.error)} />}
      {!res.error && !res.items.length && <div className="dx-pick-empty" role="status">{res.loading || !res.settled ? "Searching…" : `No one matches “${q.trim()}”.`}</div>}
      {groups.map((g) => (
        <div key={g.kind} role="group" aria-labelledby={`${id}-g-${g.kind}`}>
          <div className="dx-pick-group-h" id={`${id}-g-${g.kind}`} role="presentation">
            {g.title}
          </div>
          {g.rows.map(({ p, i }) => (
            <Option key={p.principal} id={`${id}-o${i}`} p={p} i={i} active={i === active} has={existing.get(p.principal)} onHover={onHover} onChoose={onChoose} />
          ))}
        </div>
      ))}
    </div>
  );
}

const Option = memo(function Option({ id, p, i, active, has, onHover, onChoose }: { id: string; p: Principal; i: number; active: boolean; has?: Level; onHover(i: number): void; onChoose(p: Principal): void }) {
  const name = principalLabel(p);
  const count = isGroup(p.kind) && typeof p.member_count === "number" ? peopleCount(p.member_count) : "";
  const sub = [p.sublabel, count].filter(Boolean).join(" · ");
  return (
    <div id={id} role="option" aria-selected={active} className="dx-pick-opt" onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => onHover(i)} onClick={() => onChoose(p)}>
      <Mark kind={p.kind} label={name} email={p.sublabel} avatar={p.avatar_url} size={24} />
      <span className="dx-pick-opt-text">
        <span className="dx-pick-opt-name">{name}</span>
        {sub && <span className="dx-pick-opt-sub">{sub}</span>}
      </span>
      {has && <span className="dx-pick-opt-has">Has access · {LEVEL_WORDS[has]}</span>}
    </div>
  );
});

// A search never 404s, so a 404 is a server without the people search yet (never its raw "no route" message).
function pickRefusal(error: unknown) {
  if (asConnectError(error).status !== 404) return refusal(error);
  return { title: "Finding people isn't available here yet.", hint: "This Omega Star server doesn't have it yet." };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
