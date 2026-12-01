/**
 * Formats one CSV cell (RFC 4180): wraps in quotes and doubles embedded quotes.
 * Values that a spreadsheet would treat as a formula (=, +, -, @, tab, CR) are
 * prefixed with an apostrophe to prevent CSV/formula injection when HR opens
 * the export in Excel.
 */
export function csvValue(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export function toCsv(rows) {
  return rows.map((row) => row.map(csvValue).join(',')).join('\r\n');
}

export default { csvValue, toCsv };
