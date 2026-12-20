/**
 * A .csv in a live room: a one-sheet workbook named after the file, saved back as CSV in the file's own dialect
 * (delimiter, line ends, byte-order mark). A field becomes a number, date or boolean only when it reads back exactly as
 * written ("2.5" does, "+93", "004", "1E5" and "JAN1" do not). Every other field stays text, so an unedited CSV saves
 * back byte for byte.
 *
 * The same reading as the spreadsheet editor's (app/src/modules/drive/editors/xlsx/csv.ts). The server fills the room
 * with this workbook and the editor lays it over its own, so both must read a CSV alike. Change both together.
 */

import type { Workbook } from "ooxml-core/xlsx";
import { csvToWorkbook, decodeSpreadsheetText, detectDelimiter, parseCsv, sheetNameFromFileName, sheetToCsv } from "ooxml-core/xlsx/load";

/** How a CSV file is written. */
export interface CsvDialect {
  delimiter: string;
  /** The file used CRLF line ends (or had none). */
  crlf: boolean;
  bom: boolean;
}

/** The dialect of CSV `bytes`. */
export function csvDialect(bytes: Uint8Array): CsvDialect {
  const text = decodeSpreadsheetText(bytes);
  const firstBreak = text.search(/\r?\n/u);
  return {
    delimiter: detectDelimiter(text) || ",",
    crlf: firstBreak < 0 || text[firstBreak] === "\r",
    bom: bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
  };
}

/** CSV `bytes` as a workbook with one sheet named after `fileName`. */
export function csvWorkbook(bytes: Uint8Array, fileName: string): Workbook {
  const text = decodeSpreadsheetText(bytes).replace(/^\uFEFF/u, "");
  const delimiter = detectDelimiter(text) || ",";
  const workbook = csvToWorkbook(text, {
    delimiter,
    sheetName: sheetNameFromFileName(fileName),
    conversions: { leadingZeros: false, longNumbers: false, scientific: false, letterDates: false },
    reportConversions: false,
  });
  const sheet = workbook.sheets[0];
  if (sheet === undefined) {
    return workbook;
  }
  // A field that would not be written back as it was stays its text.
  const shown = parseCsv(sheetToCsv(workbook, 0, { delimiter, escapeFormulas: false }), { delimiter });
  parseCsv(text, { delimiter }).forEach((fields, row) => {
    fields.forEach((field, col) => {
      if ((shown[row]?.[col] ?? "") === field) {
        return;
      }
      const cells = sheet.rows.get(row) ?? new Map();
      cells.set(col, { value: field });
      sheet.rows.set(row, cells);
    });
  });
  return workbook;
}

/** The first sheet of `workbook` as CSV bytes in `dialect` (values as shown, as a spreadsheet exports them). */
export function csvBytes(workbook: Workbook, dialect: CsvDialect): Uint8Array {
  const text = sheetToCsv(workbook, 0, { delimiter: dialect.delimiter, escapeFormulas: false });
  const ends = dialect.crlf ? text : text.replaceAll("\r\n", "\n");
  return new TextEncoder().encode(dialect.bom ? `\uFEFF${ends}` : ends);
}
