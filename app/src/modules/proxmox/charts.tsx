import { areaY, defineChart, lineY, ruleY } from "@tanstack/charts";
import { crosshair } from "@tanstack/charts/crosshair";
import { Chart } from "@tanstack/charts/react";
import { scaleLinear } from "@tanstack/charts/scales/linear";
import { tooltip } from "@tanstack/charts/tooltip";
import { scaleTime } from "d3-scale";
import { type ReactNode, useId, useMemo, useState } from "react";

import { cx } from "../../ui";
import { pct, tick, TIMEFRAME_LABEL, TIMEFRAME_SPAN } from "./format";
import type { History, SeriesName, Timeframe } from "./types";
import { TIMEFRAMES } from "./types";

export interface SeriesSpec {
  key: SeriesName;
  label: string;
  /** A `--viz-*` token: the line's paint. */
  color: string;
  /** Dashed, so the series reads without color too. */
  dash?: boolean;
  /** Fill under the line. */
  area?: boolean;
}

interface Row {
  t: Date;
  v: number | null;
}

const toRows = (time: readonly number[], values: ReadonlyArray<number | null> | undefined): Row[] =>
  time.map((t, i) => ({ t: new Date(t * 1000), v: values?.[i] ?? null }));

const finite = (values: ReadonlyArray<number | null> | undefined): number[] =>
  (values ?? []).filter((value): value is number => value !== null && Number.isFinite(value));

/** The legend's value: only the newest point counts as now, so a stopped guest's series (no value at its end) shows a dash. */
export function latestText(values: ReadonlyArray<number | null> | undefined, format: (value: number) => string): string {
  const last = values?.at(-1);
  return last !== null && last !== undefined && Number.isFinite(last) ? format(last) : "–";
}

/** One sentence per series for the chart's description: latest, average and peak. */
export function summarize(history: History, specs: readonly SeriesSpec[], format: (value: number) => string): string {
  const parts: string[] = [];
  for (const spec of specs) {
    const values = finite(history.series[spec.key]);
    if (!values.length) continue;
    const latest = values[values.length - 1] ?? 0;
    const avg = values.reduce((a, b) => a + b, 0) / values.length;
    const peak = Math.max(...values);
    parts.push(`${spec.label}: now ${format(latest)}, average ${format(avg)}, peak ${format(peak)}`);
  }
  return parts.length ? `${parts.join(". ")}.` : "No samples in this timeframe.";
}

export interface TimeChartProps {
  title: string;
  history: History | undefined;
  series: readonly SeriesSpec[];
  format: (value: number) => string;
  timeframe: Timeframe;
  /** Fixed y domain top, as for percentages. */
  max?: number;
  /** A dashed horizontal guide, as for an alert threshold. */
  threshold?: { value: number; label: string };
  height?: number;
  loading?: boolean;
  error?: string | null;
  /** Ticks fall on powers of 1024, for bytes. */
  binary?: boolean;
}

const HEIGHT = 168;

/** Four or five round tick values from zero up past `top`; on 1024-based steps when `binary`. */
export function ticksFor(top: number, binary = false): number[] {
  if (!(top > 0)) return [0, 1];
  const base = binary ? 1024 ** Math.max(0, Math.floor(Math.log(top) / Math.log(1024))) : 1;
  const scaled = top / base;
  const raw = scaled / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5, 10].find((m) => m * mag >= raw) ?? 10) * mag;
  const count = Math.max(1, Math.ceil(scaled / step));
  return Array.from({ length: count + 1 }, (_, i) => i * step * base);
}

/** A time series: labelled axes, a shared crosshair tooltip, a legend with the latest values, and a table view. */
export function TimeChart({ title, history, series, format, timeframe, max, threshold, height = HEIGHT, loading, error, binary = false }: TimeChartProps) {
  const [asTable, setAsTable] = useState(false);
  const headingId = useId();
  const present = useMemo(() => series.filter((spec) => history?.series[spec.key] !== undefined), [series, history]);
  const definition = useMemo(() => {
    if (!history || !present.length) return null;
    const time = history.series.time;
    const marks = [];
    for (const spec of present) {
      const rows = toRows(time, history.series[spec.key]);
      if (spec.area) marks.push(areaY(rows, { id: `${spec.key}-area`, x: "t", y2: "v", y1: 0, fill: spec.color, fillOpacity: 0.14 }));
      marks.push(
        lineY(rows, {
          id: spec.key,
          x: "t",
          y: "v",
          stroke: spec.color,
          strokeWidth: 1.5,
          strokeDasharray: spec.dash ? "4 3" : undefined,
        }),
      );
    }
    if (threshold) marks.push(ruleY([threshold.value], { stroke: "var(--muted)", strokeWidth: 1, strokeDasharray: "2 3", strokeOpacity: 0.7 }));
    marks.push(crosshair({ x: true, y: false }));
    const labelOf = new Map(present.map((spec) => [spec.key as string, spec.label]));
    const top = Math.max(...present.flatMap((spec) => finite(history.series[spec.key])), threshold?.value ?? 0, 0);
    const yTicks = max !== undefined ? [0, max * 0.25, max * 0.5, max * 0.75, max] : ticksFor(top, binary);
    const yDomain: [number, number] = [0, yTicks[yTicks.length - 1] ?? 1];
    return defineChart({
      marks,
      scales: {
        x: {
          scale: scaleTime,
          axis: { ticks: { spacing: 96, size: 0, format: (value: Date) => tick(value, timeframe) }, line: false },
        },
        y: {
          scale: scaleLinear().domain(yDomain),
          grid: { stroke: "var(--hairline)", strokeWidth: 1 },
          axis: { line: false, ticks: { values: yTicks, size: 0, format: (value: number) => format(value) } },
        },
      },
      focus: "group-x",
      maxFocusDistance: Number.POSITIVE_INFINITY,
      tooltip: {
        use: tooltip,
        className: "pve-tooltip",
        formatGroup: (points) => {
          const first = points[0];
          if (!first) return "";
          const when = (first.xValue as Date).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
          const rows = points
            .filter((point) => labelOf.has(point.markId) && typeof point.yValue === "number")
            .map((point) => `${labelOf.get(point.markId)} ${format(point.yValue as number)}`);
          return [when, ...rows].join("\n");
        },
      },
      clip: true,
    });
  }, [history, present, timeframe, max, threshold, format, binary]);

  const latest = (key: SeriesName) => latestText(history?.series[key], format);
  const description = history ? summarize(history, present, format) : "";

  return (
    <figure className="pve-chart" aria-labelledby={headingId}>
      <figcaption className="pve-chart__head">
        <h3 className="pve-chart__title" id={headingId}>
          {title}
        </h3>
        <ul className="pve-legend" aria-label={`${title} series`}>
          {present.map((spec) => (
            <li key={spec.key} className="pve-legend__item">
              <svg width="16" height="8" aria-hidden="true" className="pve-legend__swatch">
                <line x1="1" y1="4" x2="15" y2="4" stroke={spec.color} strokeWidth="2" strokeDasharray={spec.dash ? "4 3" : undefined} strokeLinecap="round" />
              </svg>
              <span>{spec.label}</span>
              <span className="pve-num">{latest(spec.key)}</span>
            </li>
          ))}
          {threshold ? (
            <li className="pve-legend__item pve-muted">
              <svg width="16" height="8" aria-hidden="true" className="pve-legend__swatch">
                <line x1="1" y1="4" x2="15" y2="4" stroke="var(--muted)" strokeWidth="1.5" strokeDasharray="2 3" />
              </svg>
              <span>{threshold.label}</span>
            </li>
          ) : null}
        </ul>
        <button type="button" className="pve-link-btn" aria-pressed={asTable} onClick={() => setAsTable((value) => !value)}>
          {asTable ? "Chart" : "Table"}
        </button>
      </figcaption>
      {error ? (
        <p className="pve-chart__empty" style={{ height }}>
          {error}
        </p>
      ) : !history || loading ? (
        <div className="pve-chart__empty" style={{ height }} aria-busy="true">
          <span className="ui-skeleton" aria-hidden="true" style={{ width: "100%", height: "100%" }} />
        </div>
      ) : !definition ? (
        <p className="pve-chart__empty" style={{ height }}>
          No data for {TIMEFRAME_SPAN[timeframe]}.
        </p>
      ) : asTable ? (
        <HistoryTable history={history} series={present} format={format} title={title} height={height} />
      ) : (
        <div className="pve-chart__plot">
          <Chart definition={definition} height={height} ariaLabel={`${title}, ${TIMEFRAME_SPAN[timeframe]}`} ariaDescription={description} />
        </div>
      )}
    </figure>
  );
}

function HistoryTable({ history, series, format, title, height }: { history: History; series: readonly SeriesSpec[]; format: (value: number) => string; title: string; height: number }) {
  const rows = history.series.time.map((t, i) => ({ t, values: series.map((spec) => history.series[spec.key]?.[i] ?? null) })).toReversed();
  return (
    <div className="pve-chart__table" style={{ maxHeight: height + 24 }} tabIndex={0} role="region" aria-label={`${title} values`}>
      <table className="pve-mini-table">
        <thead>
          <tr>
            <th scope="col">Time</th>
            {series.map((spec) => (
              <th key={spec.key} scope="col" className="pve-right">
                {spec.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.t}>
              <td className="pve-num">{new Date(row.t * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</td>
              {row.values.map((value, i) => (
                <td key={series[i]?.key ?? i} className="pve-num pve-right">
                  {value === null ? "–" : format(value)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Hour, day, week, month or year: a segmented control. */
export function TimeframeSwitch({ value, onChange, label = "Timeframe" }: { value: Timeframe; onChange: (next: Timeframe) => void; label?: string }) {
  return (
    <div className="pve-segmented" role="group" aria-label={label}>
      {TIMEFRAMES.map((timeframe) => (
        <button key={timeframe} type="button" className="pve-segmented__btn" aria-pressed={timeframe === value} onClick={() => onChange(timeframe)}>
          {TIMEFRAME_LABEL[timeframe]}
        </button>
      ))}
    </div>
  );
}

interface SparkRow {
  t: number;
  v: number | null;
}

/** A sparkline of one or two series on a shared scale: no guides, no focus; the numbers sit beside it. */
export function Sparkline({
  a,
  b,
  label,
  width = 88,
  height = 24,
}: {
  a: readonly SparkRow[];
  b?: readonly SparkRow[];
  label: string;
  width?: number;
  height?: number;
}) {
  const definition = useMemo(() => {
    const values = [...a, ...(b ?? [])].map((row) => row.v).filter((v): v is number => v !== null);
    if (values.length < 2) return null;
    const top = Math.max(...values, 1);
    const times = [...a, ...(b ?? [])].map((row) => row.t);
    const marks = [lineY(a, { id: "a", x: "t", y: "v", stroke: "var(--viz-1)", strokeWidth: 1.25 })];
    if (b) marks.push(lineY(b, { id: "b", x: "t", y: "v", stroke: "var(--viz-3)", strokeWidth: 1.25, strokeDasharray: "3 2" }));
    return defineChart({
      marks,
      scales: {
        x: { scale: scaleLinear().domain([Math.min(...times), Math.max(...times)]) },
        y: { scale: scaleLinear().domain([0, top * 1.1]) },
      },
      guides: false,
      margin: 2,
      focus: false,
      keyboard: false,
      clip: true,
    });
  }, [a, b]);
  if (!definition) return <span className="pve-spark pve-spark--empty" style={{ width, height }} aria-hidden="true" />;
  return (
    <span className="pve-spark" style={{ width, height }}>
      <Chart definition={definition} width={width} height={height} ariaLabel={label} tabIndex={-1} />
    </span>
  );
}

export type MeterLevel = "ok" | "near" | "over";

/**
 * A usage meter: a track, its fill, a tick at the alert threshold, and the value as text beside it.
 * Fill stays neutral until the value nears the threshold; the word and the number always carry the meaning.
 */
export function Meter({
  value,
  label,
  threshold,
  detail,
  text,
  size = "row",
  labelled = false,
  className,
}: {
  /** 0..1 */
  value: number | null;
  label: string;
  threshold?: number;
  /** Shown after the percentage, as `212 of 512 GiB`. */
  detail?: ReactNode;
  /** Replaces the percentage text. */
  text?: string;
  size?: "row" | "wide";
  /** Shows `label` above the bar, as the fleet line does. */
  labelled?: boolean;
  className?: string;
}) {
  const v = value === null || !Number.isFinite(value) ? null : Math.max(0, Math.min(1, value));
  const lvl: MeterLevel = v === null || threshold === undefined ? "ok" : v >= threshold ? "over" : v >= threshold - 0.1 ? "near" : "ok";
  const shown = text ?? (v === null ? "–" : pct(v));
  const valueText = [shown, typeof detail === "string" ? detail : null, threshold !== undefined ? `alert at ${pct(threshold)}` : null, lvl === "over" ? "over the alert line" : null]
    .filter(Boolean)
    .join(", ");
  return (
    <div
      className={cx("pve-meter", `pve-meter--${size}`, `pve-meter--${lvl}`, labelled && "pve-meter--labelled", className)}
      {...(v === null
        ? { role: "img", "aria-label": `${label}: not reporting` }
        : { role: "meter", "aria-label": label, "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.round(v * 100), "aria-valuetext": valueText })}
    >
      {labelled ? (
        <span className="pve-meter__label" aria-hidden="true">
          {label}
        </span>
      ) : null}
      <span className="pve-meter__value pve-num" aria-hidden="true">
        {shown}
      </span>
      <svg className="pve-meter__bar" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true" focusable="false">
        <rect className="pve-meter__track" x="0" y="0" width="100" height="6" />
        {v !== null && v > 0 ? <rect className="pve-meter__fill" x="0" y="0" width={Math.max(1.5, v * 100)} height="6" /> : null}
        {threshold !== undefined ? <rect className="pve-meter__tick" x={Math.min(99, threshold * 100)} y="0" width="1" height="6" /> : null}
      </svg>
      {detail ? (
        <span className="pve-meter__detail pve-num" aria-hidden="true">
          {detail}
        </span>
      ) : null}
    </div>
  );
}
