// Calendar for date chips. Active: focus moves into the grid (arrows, PageUp/PageDown, Shift = year, Home/End,
// Enter picks). Passive (`onCursor`): the editor keeps focus and its keys move the date; clicks never steal focus.
import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { addMonths, monthGrid, moveDay, sameMonth, todayIso, weekStartOf } from "./dates";
import { parseIsoDate } from "../../../views/inline";
import { keyLabel } from "../../../ui/keys";
import { useShownFocus } from "./focus";

export interface DatePickerProps {
  value: string;
  onPick(iso: string): void;
  /** Passive mode: the highlighted day is `value`, moved by the caller (the editor keeps focus). */
  onCursor?(iso: string): void;
}

const fmt = (iso: string, o: Intl.DateTimeFormatOptions) => (parseIsoDate(iso) ?? new Date()).toLocaleDateString(undefined, o);
const LONG: Intl.DateTimeFormatOptions = { weekday: "long", month: "long", day: "numeric", year: "numeric" };

/** Column headers starting at `weekStart` (2026-11-15 is a Sunday). */
function weekdays(weekStart: number): { short: string; long: string }[] {
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(2026, 10, 15 + ((weekStart + i) % 7));
    return { short: d.toLocaleDateString(undefined, { weekday: "short" }), long: d.toLocaleDateString(undefined, { weekday: "long" }) };
  });
}

const weeks = (days: string[]) => Array.from({ length: 6 }, (_, i) => days.slice(i * 7, i * 7 + 7));

/** Buttons activate on keydown here: the default activation lets the same Enter reach the editor once it has focus. */
export function activateOnKeyDown(e: KeyboardEvent): void {
  if ((e.key !== "Enter" && e.key !== " ") || !(e.target instanceof HTMLButtonElement)) return;
  e.preventDefault();
  e.target.click();
}

interface DayProps {
  iso: string;
  value: string;
  cursor: string;
  today: string;
  focusable: boolean;
  onPick(iso: string): void;
}

function dayClass({ iso, value, cursor, today }: DayProps): string {
  const flags: [string, boolean][] = [["is-out", !sameMonth(iso, cursor)], ["is-today", iso === today], ["is-selected", iso === value], ["is-cursor", iso === cursor]];
  return ["os-in-day", ...flags.filter(([, on]) => on).map(([c]) => c)].join(" ");
}

function Day(p: DayProps) {
  const { iso, onPick } = p;
  return (
    <td role="gridcell" aria-selected={iso === p.value}>
      <button
        type="button"
        className={dayClass(p)}
        tabIndex={p.focusable && iso === p.cursor ? 0 : -1}
        data-iso={iso}
        aria-label={fmt(iso, LONG)}
        aria-current={iso === p.today ? "date" : undefined}
        onClick={() => onPick(iso)}
      >
        {Number(iso.slice(8))}
      </button>
    </td>
  );
}

export function DatePicker({ value, onPick, onCursor }: DatePickerProps) {
  const passive = !!onCursor;
  const [own, setOwn] = useState(value);
  const cursor = passive ? value : own;
  const move = onCursor ?? setOwn;
  const weekStart = useMemo(() => weekStartOf(), []);
  const heads = useMemo(() => weekdays(weekStart), [weekStart]);
  const grid = useRef<HTMLTableElement>(null);
  const today = todayIso();
  const title = fmt(cursor, { month: "long", year: "numeric" });

  useShownFocus(() => grid.current?.querySelector<HTMLElement>(`[data-iso="${cursor}"]`), [cursor], !passive);

  const onKey = (e: KeyboardEvent) => {
    const next = moveDay(e.key, cursor, e.shiftKey, weekStart);
    if (!next) return;
    e.preventDefault();
    move(next);
  };

  return (
    <div className="os-in-cal" onMouseDown={passive ? (e) => e.preventDefault() : undefined} onKeyDown={activateOnKeyDown}>
      <div className="os-in-cal-head">
        <span className="os-in-cal-title" aria-live="polite">{title}</span>
        <button type="button" className="os-ib" aria-label="Previous month" title={`Previous month  ${keyLabel("PageUp")}`} tabIndex={passive ? -1 : 0} onClick={() => move(addMonths(cursor, -1))}>
          <ChevronLeft size={16} />
        </button>
        <button type="button" className="os-ib" aria-label="Next month" title={`Next month  ${keyLabel("PageDown")}`} tabIndex={passive ? -1 : 0} onClick={() => move(addMonths(cursor, 1))}>
          <ChevronRight size={16} />
        </button>
      </div>
      <table ref={grid} role="grid" aria-label={title} className="os-in-cal-grid" onKeyDown={passive ? undefined : onKey}>
        <thead>
          <tr>
            {heads.map((h) => (
              <th key={h.long} scope="col" abbr={h.long}>
                {h.short}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weeks(monthGrid(cursor, weekStart)).map((week) => (
            <tr key={week[0]}>
              {week.map((iso) => (
                <Day key={iso} iso={iso} value={value} cursor={cursor} today={today} focusable={!passive} onPick={onPick} />
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="os-in-cal-foot">
        <button type="button" className="os-in-textbtn" tabIndex={passive ? -1 : 0} onClick={() => onPick(today)}>
          Today
        </button>
        {passive ? <span className="os-in-hint">Arrow keys change it · {keyLabel("Enter")} done</span> : null}
      </div>
    </div>
  );
}
