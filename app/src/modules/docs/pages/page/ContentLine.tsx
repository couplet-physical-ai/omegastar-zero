// The editor met content it cannot show (onSchemaMismatch; it locks itself and draws neutral placeholders). Written
// by a newer Omega Star → reload or update; otherwise the page holds something unreadable → Repair for editors.

import { RefreshCw, TriangleAlert } from "lucide-react";
import { isDesktop } from "../../host/omega";
import { openUpdateSettings } from "../../host/shell";
import { SCHEMA_VERSION } from "../../schema/spec";
import { atLeast, type Page } from "../../data/types";
import type { SchemaMismatchInfo } from "../../shell/editorApi";

export interface Mismatch {
  /** The page was written by a newer schema than this build carries. */
  newer: boolean;
  /** Unknown nodes + unknown mark runs, as the editor counted them. */
  count: number;
}

/** What the editor reported (onSchemaMismatch's info), against the page's schema version. */
export function mismatchOf(info: Pick<SchemaMismatchInfo, "count"> | null | undefined, page: Pick<Page, "schema_version">): Mismatch {
  return { newer: (page.schema_version ?? 0) > SCHEMA_VERSION, count: info?.count ?? 0 };
}

export function ContentLine({ mismatch, page, onRepair }: { mismatch: Mismatch; page: Page; onRepair?(): void }) {
  if (mismatch.newer)
    return (
      <p className="dx-notice" role="status">
        <RefreshCw size={14} aria-hidden />
        <span>A newer version of Omega Star wrote this page: {isDesktop ? "update" : "reload"} to see and edit it.</span>
        <button type="button" className="btn ghost" onClick={() => (isDesktop ? openUpdateSettings() : location.reload())}>
          {isDesktop ? "Update" : "Reload"}
        </button>
      </p>
    );
  const what = mismatch.count > 1 ? `${mismatch.count} parts that cannot be shown` : "content that cannot be shown";
  return (
    <p className="dx-notice" role="status">
      <TriangleAlert size={14} aria-hidden />
      <span>This page holds {what}. It is read-only until it is repaired.</span>
      {onRepair && atLeast(page.my_level, "edit") && (
        <button type="button" className="btn ghost" onClick={onRepair}>
          Repair
        </button>
      )}
    </p>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
