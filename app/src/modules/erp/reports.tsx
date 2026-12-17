import { useEffect, useRef, useState } from "react";

import { useLoad } from "../../shell/useLoad";
import { Button, EmptyState, Form, formKey, Skeleton, SubmitButton, TextField, useForm } from "../../ui";
import { erpApi } from "./api";
import { formatDate, formatDecimal, formatMoney, todayDate } from "./format";
import { errorText, locale } from "./parts";
import { day, notBefore } from "./rules";
import { type ErpColumn, ErpTable } from "./table";
import type { Report, ReportColumn, ReportResult } from "./types";

type Cell = string | number | null | undefined;

export function formatCell(column: ReportColumn, value: Cell, currency: string | null): string {
  if (value === null || value === undefined || value === "") return "";
  const loc = locale();
  if (column.type === "money") return currency ? formatMoney({ amount: String(value), currency }, loc) : formatDecimal(String(value), loc);
  if (column.type === "number") return typeof value === "number" ? new Intl.NumberFormat(loc).format(value) : formatDecimal(String(value), loc);
  if (column.type === "date") return formatDate(String(value), loc);
  return String(value);
}

const startOfYear = (date: string): string => `${date.slice(0, 4)}-01-01`;

function ResultTable({ report, result }: { report: Report; result: ReportResult }) {
  if (!result.rows.length) return <EmptyState icon="list" title="Nothing in this period" />;
  type Row = { key: string; cells: Record<string, Cell> };
  const rows: Row[] = result.rows.map((cells, index) => ({ key: String(index), cells }));
  const columns: ErpColumn<Row>[] = result.columns.map((column) => ({
    key: column.key,
    header: column.label,
    align: column.type === "money" || column.type === "number" ? "right" : "left",
    mono: column.type === "link",
    render: (row) => {
      const text = formatCell(column, row.cells[column.key], result.currency);
      return column.type === "money" || column.type === "number" ? <span className="erp-num">{text}</span> : text;
    },
  }));
  const totals = result.totals;
  const foot = totals ? (
    <tr>
      {result.columns.map((column, index) => {
        const text = index === 0 ? "Total" : formatCell(column, totals[column.key], result.currency);
        const numeric = column.type === "money" || column.type === "number";
        const className = [numeric ? "erp-right" : "", text ? "" : "erp-cell-empty"].filter(Boolean).join(" ") || undefined;
        return (
          <td key={column.key} className={className} data-label={index === 0 ? undefined : column.label}>
            {index === 0 ? text : <span className="erp-num">{text}</span>}
          </td>
        );
      })}
    </tr>
  ) : undefined;
  return <ErpTable columns={columns} rows={rows} rowKey={(row) => row.key} label={report.name} foot={foot} />;
}

interface PeriodValues {
  from: string;
  to: string;
}

function ReportPane({ report }: { report: Report }) {
  const hasFrom = report.filters.includes("from");
  const [initial] = useState<PeriodValues>(() => {
    const today = todayDate();
    return { from: startOfYear(today), to: today };
  });
  const [applied, setApplied] = useState({ ...initial, round: 0 });
  const form = useForm({
    formKey: formKey("erp", "report", report.name),
    initial,
    rules: hasFrom ? { from: day, to: { required: true, ...notBefore("from", "To cannot be before From.") } } : { to: { required: true, ...day } },
    onSubmit: (values: PeriodValues) => setApplied((old) => ({ ...values, round: old.round + 1 })),
    serverFields: { from_date: "from", to_date: "to" },
  });
  const body = { ...(hasFrom ? { from: applied.from } : {}), to: applied.to };
  const result = useLoad(() => erpApi.runReport(report.name, body), `${report.name}|${JSON.stringify(body)}|${applied.round}`);
  const fresh = result.data && !result.loading;
  const failed = result.error && !result.loading ? result.error : null;
  const onFields = Boolean(failed && Object.keys(failed.fields).length);
  const { fail } = form;
  const failRef = useRef(fail);
  useEffect(() => {
    failRef.current = fail;
  });
  useEffect(() => {
    if (failed && Object.keys(failed.fields).length) failRef.current(failed);
  }, [failed]);
  return (
    <section className="erp-card" aria-labelledby="erp-report-title" aria-busy={result.loading || undefined}>
      <Form form={form} className="erp-report-run" aria-labelledby="erp-report-title">
        <h2 id="erp-report-title" className="erp-panel__title" style={{ flex: "1 1 100%" }}>
          {report.name}
        </h2>
        {hasFrom ? <TextField name="from" label="From" type="date" /> : null}
        <TextField name="to" label={hasFrom ? "To" : "As of"} type="date" />
        <SubmitButton busy={result.loading && Boolean(result.data)}>Run</SubmitButton>
      </Form>
      {failed && !onFields ? (
        <p className="erp-form-error" role="alert" style={{ margin: "var(--s-4)" }}>
          {errorText(failed)}
        </p>
      ) : result.data ? (
        <div style={fresh && !failed ? undefined : { opacity: 0.6 }}>
          <ResultTable report={report} result={result.data} />
        </div>
      ) : (
        <div className="erp-skeleton" aria-hidden="true">
          <Skeleton height={28} />
          <Skeleton height={28} />
        </div>
      )}
      <p className="erp-hint" style={{ padding: "var(--s-3) var(--s-4)" }}>
        <span className="erp-hint__part">
          CLI <code>{`omzero erp reports-run '${report.name}'`}</code>
        </span>
        <span className="erp-hint__part">
          MCP <code>erp_reports_run</code>
        </span>
      </p>
    </section>
  );
}

/** The allowed financial reports: pick one, set the period, run it. */
export function ReportsView() {
  const list = useLoad(() => erpApi.reports(), "reports");
  const reports = list.data?.items ?? [];
  const [picked, setPicked] = useState<string | null>(null);
  const report = reports.find((entry) => entry.name === picked) ?? reports[0] ?? null;

  if (list.error && !list.data) {
    return (
      <div className="erp-card erp-error" role="alert">
        <span>Reports could not be loaded. {errorText(list.error)}</span>
        <Button size="sm" onClick={list.reload}>
          Try again
        </Button>
      </div>
    );
  }
  if (!list.data) {
    return (
      <div className="erp-card erp-skeleton" aria-busy="true" aria-label="Loading reports">
        <Skeleton height={28} />
        <Skeleton height={28} />
      </div>
    );
  }
  return (
    <div className="erp-reports">
      <nav className="erp-card" aria-label="Reports">
        <ul className="erp-report-list">
          {reports.map((entry) => (
            <li key={entry.name}>
              <button
                type="button"
                className="erp-report-pick"
                aria-current={entry.name === report?.name ? "true" : undefined}
                onClick={() => setPicked(entry.name)}
              >
                <span>{entry.name}</span>
                <span className="erp-report-pick__desc">{entry.description}</span>
              </button>
            </li>
          ))}
        </ul>
      </nav>
      {report ? <ReportPane key={report.name} report={report} /> : <EmptyState icon="list" title="No reports are available" />}
    </div>
  );
}
