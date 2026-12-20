// A .csv opens as a one-sheet workbook and saves back as .csv in the same dialect (delimiter, line ends, BOM).
// A field becomes a number, date or boolean only when it reads back exactly as written ("2.5" does, "+93" and "004"
// do not). Every other field stays text, so an unedited CSV saves back byte for byte.
import { csvToWorkbook, decodeSpreadsheetText, detectDelimiter, parseCsv, sheetNameFromFileName, sheetToCsv } from "ooxml-core/xlsx/load";
import type { Workbook } from "ooxml-core/xlsx";

export interface CsvDialect {
  delimiter: string;
  /** The file used CRLF line ends (or had none). */
  crlf: boolean;
  bom: boolean;
}

export const isCsvName = (name: string): boolean => /\.csv$/i.test(name.trim());

const decode = (bytes: Uint8Array): string => decodeSpreadsheetText(bytes);

export function csvDialect(bytes: Uint8Array): CsvDialect {
  const text = decode(bytes);
  const firstBreak = text.search(/\r?\n/);
  return {
    delimiter: detectDelimiter(text) || ",",
    crlf: firstBreak < 0 || text[firstBreak] === "\r",
    bom: bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
  };
}

/** The CSV as a workbook with one sheet named after the file. */
export function csvWorkbook(bytes: Uint8Array, fileName: string): Workbook {
  const text = decode(bytes).replace(/^\uFEFF/, "");
  const delimiter = detectDelimiter(text) || ",";
  const workbook = csvToWorkbook(text, {
    delimiter,
    sheetName: sheetNameFromFileName(fileName),
    conversions: { leadingZeros: false, longNumbers: false, scientific: false, letterDates: false },
    reportConversions: false,
  });
  const sheet = workbook.sheets[0];
  if (!sheet) return workbook;
  const shown = parseCsv(sheetToCsv(workbook, 0, { delimiter, escapeFormulas: false }), { delimiter });
  parseCsv(text, { delimiter }).forEach((fields, row) => {
    fields.forEach((field, col) => {
      if ((shown[row]?.[col] ?? "") === field) return;
      const cells = sheet.rows.get(row) ?? new Map();
      cells.set(col, { value: field });
      sheet.rows.set(row, cells);
    });
  });
  return workbook;
}

/** The first sheet as CSV text in the file's own dialect (values as shown, as a spreadsheet exports them). */
export function csvText(workbook: Workbook, dialect: CsvDialect): string {
  // The values are written as they are: the file was a CSV before and stays one.
  const text = sheetToCsv(workbook, 0, { delimiter: dialect.delimiter, escapeFormulas: false });
  const ends = dialect.crlf ? text : text.replace(/\r\n/g, "\n");
  return dialect.bom ? `\uFEFF${ends}` : ends;
}

/** How many sheets Save as .csv would leave out (every sheet after the first). */
export const droppedSheets = (workbook: Workbook | null | undefined): number => Math.max(0, (workbook?.sheets.length ?? 1) - 1);
