import { useState } from "react";

import { api } from "../../api/client";
import { Button } from "../../ui";
import { download, errorText, type Filters, filterQuery } from "./api";
import { FilePick } from "./pick";

interface ImportResult {
  created: number;
  errors: { row: number; field: string; code: string }[];
}

export function ImportExportTab({ filters }: { filters: Filters }) {
  const [result, setResult] = useState<ImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function template() {
    try {
      const out = await api.get<{ csv: string }>("/api/v1/expenses/import/template");
      download("expenses-template.csv", out.csv);
    } catch (e) {
      setError(errorText(e));
    }
  }
  async function exportCsv() {
    try {
      const text = await api.get<string>("/api/v1/expenses/export.csv", filterQuery(filters));
      download("expenses.csv", text);
    } catch (e) {
      setError(errorText(e));
    }
  }
  async function pick(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(await api.post<ImportResult>("/api/v1/expenses/import", { csv: await file.text() }));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="exp-page">
      <div className="exp-section">
        <h2>Import</h2>
        <p className="exp-note">Download the template, fill it in, then choose the file. Each row becomes one expense.</p>
        <div className="exp-actions">
          <Button onClick={() => void template()}>Download template</Button>
          <FilePick label="Choose CSV to import" accept=".csv,text/csv" disabled={busy} onFiles={(files) => void pick(files[0])} />
        </div>
        {result ? (
          <div role="status">
            <p>{result.created} created</p>
            {result.errors.length ? (
              <ul>
                {result.errors.map((r, i) => (
                  <li key={i}>
                    Row {r.row}: {r.field} {r.code}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="exp-section">
        <h2>Export</h2>
        <p className="exp-note">Exports the expenses that match the filters on the Expenses tab.</p>
        <div className="exp-actions">
          <Button onClick={() => void exportCsv()}>Export CSV</Button>
        </div>
      </div>
      {error ? (
        <p className="exp-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
