/*
 * CSV writer (RFC 4180) with formula-injection protection: a cell a spreadsheet would evaluate
 * (starting with = + - @, a tab or a carriage return, also after leading spaces) is prefixed with
 * an apostrophe, so customer-written text such as a CSAT comment is shown, never executed.
 */

const FORMULA_START = /^[\s]*[=+\-@\t\r]/;

export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  let s = value;
  if (FORMULA_START.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvRow(values: readonly (string | number | null | undefined)[]): string {
  return `${values.map(csvCell).join(',')}\r\n`;
}
