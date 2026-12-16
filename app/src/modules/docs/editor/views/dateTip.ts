// A date's tooltip (lazy chunk): the day relative to today and the full date. The parser is handed in, so this
// chunk imports nothing that first paint ships.
type Parse = (iso: string | null | undefined) => Date | null;

const DAY_MS = 86_400_000;

/** "today", "in 3 days", "2 weeks ago", ... in the viewer's locale. */
function relativeDay(d: Date, now = new Date()): string {
  const days = Math.round((d.getTime() - new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) / DAY_MS);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  const abs = Math.abs(days);
  if (abs < 7) return rtf.format(days, "day");
  if (abs < 30) return rtf.format(Math.round(days / 7), "week");
  if (abs < 365) return rtf.format(Math.round(days / 30.44), "month");
  return rtf.format(Math.round(days / 365.25), "year");
}

export default function dateTip(parse: Parse) {
  return (iso: string | null): string => {
    const d = parse(iso);
    if (!d) return "";
    const rel = relativeDay(d);
    return `${rel.charAt(0).toUpperCase()}${rel.slice(1)} · ${d.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}`;
  };
}
