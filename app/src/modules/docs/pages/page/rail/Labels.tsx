// The page's labels as chips. Edit access adds one with a combobox that suggests labels already in use (GET
// /labels?q=) and removes one with its ×; both show at once and come back if the server says no.

import { memo, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { X } from "lucide-react";
import { useDocsQuery } from "../../../data/hooks";
import { paths } from "../../../data/client";
import { asConnectError } from "../../../host/connect";
import { atLeast, labelCount, type Label, type Page } from "../../../data/types";
import { gatherLabels, type LabelsSoFar } from "../../../data/labels";
import { addLabel, LABEL_RE, normLabel, removeLabel } from "./writes";

const MAX_SUGGESTIONS = 6;
/** `a` then what of `b` it lacks (a stale cursor restarts the list, so the next page may repeat names). */
const union = (a: Label[], b: Label[]) => [...a, ...b.filter((l) => !a.some((x) => x.name === l.name))];
/** The highlighted suggestion after an arrow key: -1 is the typed text, then 0..n-1, wrapping. */
const step = (a: number, d: number, n: number) => ((a + 1 + d + n + 1) % (n + 1)) - 1;

function useDebounced<T>(v: T, ms: number): T {
  const [d, setD] = useState(v);
  useEffect(() => {
    const t = setTimeout(() => setD(v), ms);
    return () => clearTimeout(t);
  }, [v, ms]);
  return d;
}

export function Labels({ page }: { page: Page }) {
  const canEdit = atLeast(page.my_level, "edit");
  const [error, setError] = useState<string | null>(null);
  const fail = (verb: string) => (e: unknown) => setError(`Couldn't ${verb}. ${asConnectError(e).hint || "Try again."}`);
  const add = (name: string) => {
    setError(null);
    void addLabel(page.id, name).catch(fail(`add “${normLabel(name)}”`));
  };
  const remove = (name: string) => {
    setError(null);
    void removeLabel(page.id, name).catch(fail(`remove “${name}”`));
  };
  // GET /pages/{id} carries `labels` since 0.3.0; older servers leave it out, so none show until one is added here.
  const labels = page.labels ?? [];
  return (
    <div className="dx-labels-box">
      {labels.length > 0 ? (
        <ul className="dx-labels" aria-label="Labels">
          {labels.map((l) => <Chip key={l} name={l} onRemove={canEdit ? remove : undefined} />)}
        </ul>
      ) : (
        !canEdit && <p className="dx-rail-empty">No labels.</p>
      )}
      {canEdit && <AddLabel have={labels} onAdd={add} onInvalid={setError} />}
      {error && <p className="dx-rail-note dx-bad" role="alert">{error}</p>}
    </div>
  );
}

const Chip = memo(function Chip({ name, onRemove }: { name: string; onRemove?(name: string): void }) {
  return (
    <li className="dx-label">
      <span>{name}</span>
      {onRemove && (
        <button type="button" className="dx-label-x" aria-label={`Remove label ${name}`} onClick={() => onRemove(name)}>
          <X size={12} aria-hidden />
        </button>
      )}
    </li>
  );
});

function AddLabel({ have, onAdd, onInvalid }: { have: string[]; onAdd(name: string): void; onInvalid(msg: string | null): void }) {
  const id = useId();
  const [draft, setDraft] = useState("");
  const [focused, setFocused] = useState(false);
  const [active, setActive] = useState(-1);
  const q = useDebounced(normLabel(draft), 150);
  const sugg = useDocsQuery<LabelsSoFar>(focused ? `${paths.labels(q)}#gathered` : null, () => gatherLabels(q, MAX_SUGGESTIONS + have.length));
  // The last answer stays up while the next query loads, so the list updates in place instead of blinking.
  const last = useRef<LabelsSoFar | undefined>(undefined);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  if (sugg.data) last.current = sugg.data;
  // "Show more" for this q only: a cursor never outlives the text it was asked for.
  const [extra, setExtra] = useState<{ q: string; got: LabelsSoFar } | null>(null);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  const got = extra?.q === q ? extra.got : (sugg.data ?? last.current);
  const options = (focused ? got?.items ?? [] : []).filter((l) => !have.includes(l.name)).slice(0, extra?.q === q ? 40 : MAX_SUGGESTIONS);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  const more = focused && !!got?.cursor;
  const rows = options.length + (more ? 1 : 0);
  const open = focused && rows > 0;
  // oxlint-disable-next-line react/exhaustive-effect-dependencies, react/set-state-in-effect -- dependencies chosen on purpose, as in the Folio source; resets local state when its input changes, as in the Folio source
  useEffect(() => setActive(-1), [q]);
  const showMore = () => {
    if (!got?.cursor) return;
    void gatherLabels(q, MAX_SUGGESTIONS, got.cursor).then((r) => setExtra({ q, got: { items: union(got.items, r.items), cursor: r.cursor } }), () => {});
  };
  const commit = (raw: string) => {
    const name = normLabel(raw);
    if (!name) return;
    if (!LABEL_RE.test(name)) return onInvalid("A label is one word (no spaces or commas), up to 64 characters.");
    onInvalid(null);
    if (!have.includes(name)) onAdd(name);
    setDraft("");
  };
  const key = (e: KeyboardEvent<HTMLInputElement>) => {
    const moves: Record<string, number> = { ArrowDown: 1, ArrowUp: -1 };
    if (e.key in moves && rows) {
      e.preventDefault();
      setActive((a) => step(a, moves[e.key] ?? 0, rows));
    } else if (e.key === "Enter" && more && active === options.length) {
      e.preventDefault();
      showMore();
    } else if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      commit(active >= 0 && options[active] ? options[active].name : draft);
    } else if (e.key === "Escape" && (draft || open)) {
      e.preventDefault();
      e.stopPropagation();
      setDraft("");
      setFocused(false);
    }
  };
  return (
    <div className="dx-label-add">
      <input
        className="field" value={draft} placeholder="Add a label" aria-label="Add a label" role="combobox" aria-autocomplete="list"
        aria-expanded={open} aria-controls={`${id}-list`} aria-activedescendant={open && active >= 0 ? `${id}-${active}` : undefined}
        onChange={(e) => setDraft(e.target.value)} onKeyDown={key} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
      />
      {open && (
        <ul className="dx-label-list" id={`${id}-list`} role="listbox" aria-label="Labels in use">
          {options.map((l, i) => (
            <li
              key={l.name} id={`${id}-${i}`} role="option" aria-selected={i === active} className="dx-label-opt"
              onMouseDown={(e) => e.preventDefault()} onClick={() => commit(l.name)}
            >
              <span>{l.name}</span>
              <span className="dx-label-n">{labelCount(l)}</span>
            </li>
          ))}
          {more && (
            <li
              id={`${id}-${options.length}`} role="option" aria-selected={active === options.length} className="dx-label-opt dx-label-more"
              onMouseDown={(e) => e.preventDefault()} onClick={showMore}
            >
              Show more labels
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
