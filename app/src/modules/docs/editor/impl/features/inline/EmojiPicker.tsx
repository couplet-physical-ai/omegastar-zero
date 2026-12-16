// Emoji grid for the toolbar/slash "Emoji" command: search field (keeps focus), recent row, groups, arrow keys
// move through the grid by visual rows, Enter inserts, the footer names the active emoji.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useShownFocus } from "./focus";
import { emojiData, findEmoji, loadEmoji, recentEmoji, type Emoji, type EmojiData } from "./emoji";

const COLS = 9;

interface Section {
  label: string;
  items: Emoji[];
}

const byGroup = new WeakMap<EmojiData, Section[]>();

function groups(d: EmojiData): Section[] {
  let out = byGroup.get(d);
  if (!out) byGroup.set(d, (out = d.groups.map((g) => ({ label: g.label, items: d.list.filter((e) => e.group === g.id) }))));
  return out;
}

function sectionsFor(d: EmojiData | null, q: string): Section[] {
  if (!d) return [];
  if (q.trim()) return [{ label: "Results", items: findEmoji(q, 180) ?? [] }];
  const recent = recentEmoji().map((r) => d.byName.get(r.name) ?? d.list.find((e) => e.char === r.char)).filter((e): e is Emoji => !!e);
  return recent.length ? [{ label: "Recently used", items: recent.slice(0, COLS * 2) }, ...groups(d)] : groups(d);
}

/** Visual rows (indices into the flat list) and each index's row/column, for up/down by row. */
function layout(sections: Section[]): { rows: number[][]; where: [number, number][] } {
  const rows: number[][] = [];
  const where: [number, number][] = [];
  let i = 0;
  for (const s of sections) {
    for (let c = 0; c < s.items.length; c += COLS) {
      const row = s.items.slice(c, c + COLS).map(() => i++);
      row.forEach((idx, col) => (where[idx] = [rows.length, col]));
      rows.push(row);
    }
  }
  return { rows, where };
}

function step(key: string, active: number, nav: ReturnType<typeof layout>, count: number): number | null {
  if (key === "ArrowLeft") return Math.max(0, active - 1);
  if (key === "ArrowRight") return Math.min(count - 1, active + 1);
  if (key !== "ArrowUp" && key !== "ArrowDown") return null;
  const [r, c] = nav.where[active] ?? [0, 0];
  const row = nav.rows[r + (key === "ArrowUp" ? -1 : 1)];
  return row ? row[Math.min(c, row.length - 1)]! : active;
}

function useEmoji(): { data: EmojiData | null; failed: boolean } {
  const [data, setData] = useState(emojiData);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!data) loadEmoji().then(setData, () => setFailed(true));
  }, [data]);
  return { data, failed };
}

export function EmojiPicker({ onPick }: { onPick(e: Emoji): void }) {
  const { data, failed } = useEmoji();
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  useShownFocus(() => field.current, []);
  const sections = useMemo(() => sectionsFor(data, q), [data, q]);
  const flat = useMemo(() => sections.flatMap((s) => s.items), [sections]);
  const nav = useMemo(() => layout(sections), [sections]);
  const current = flat[Math.min(active, flat.length - 1)];

  useEffect(() => box.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" }), [active]);

  const onKey = (e: KeyboardEvent) => {
    const next = step(e.key, active, nav, flat.length);
    if (next !== null) {
      e.preventDefault();
      setActive(next);
    } else if (e.key === "Enter" && current) {
      e.preventDefault();
      onPick(current);
    }
  };

  let index = 0;
  return (
    <div className="os-in-emoji">
      <input
        ref={field}
        className="os-field"
        placeholder="Search emoji"
        aria-label="Search emoji"
        role="combobox"
        aria-expanded="true"
        aria-controls={id}
        aria-activedescendant={current ? `${id}-${active}` : undefined}
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setActive(0);
        }}
        onKeyDown={onKey}
      />
      <div ref={box} id={id} className="os-in-emoji-scroll" role="listbox" aria-label="Emoji">
        {!data ? <div className="os-menu-empty">{failed ? "Couldn't load emoji" : "Loading emoji…"}</div> : null}
        {data && !flat.length ? <div className="os-menu-empty">No emoji match “{q.trim()}”</div> : null}
        {sections.map((s) => (
          <section key={s.label} className="os-in-emoji-sec" aria-label={s.label}>
            <div className="os-menu-group">{s.label}</div>
            <div className="os-in-emoji-grid">
              {s.items.map((e) => {
                // oxlint-disable-next-line react/immutability -- numbers the options within this render
                const i = index++;
                return (
                  <button
                    key={`${s.label}:${e.char}`}
                    type="button"
                    tabIndex={-1}
                    id={`${id}-${i}`}
                    data-index={i}
                    role="option"
                    aria-selected={i === active}
                    aria-label={e.label}
                    className={`os-in-emoji-cell${i === active ? " is-active" : ""}`}
                    onMouseDown={(ev) => ev.preventDefault()}
                    onMouseMove={() => i !== active && setActive(i)}
                    onClick={() => onPick(e)}
                  >
                    {e.char}
                  </button>
                );
              })}
            </div>
          </section>
        ))}
      </div>
      <div className="os-in-emoji-foot" aria-hidden="true">
        {current ? (
          <>
            <span className="os-in-emo-big">{current.char}</span>
            <span className="os-in-emoji-name">:{current.name}:</span>
            <span className="os-in-emoji-label">{current.label}</span>
          </>
        ) : null}
      </div>
    </div>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
