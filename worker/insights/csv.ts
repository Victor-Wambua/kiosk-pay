import { nairobiTime } from '../../shared/time';

/** One CSV cell. Quotes when needed, and defuses spreadsheet formulas (cells starting with = + - @ tab or CR). */
export function csvCell(v: string | number | null): string {
  if (v === null) return '';
  let s = String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export interface ExportRow {
  day: string;
  created_at: number;
  ref: string;
  attendant_name: string;
  amount: number;
  status: string;
  receipt: string | null;
  phone_masked: string;
  manual_reason: string | null;
}

export const CSV_HEADER = [
  'date',
  'time_nairobi',
  'ref',
  'attendant',
  'amount_kes',
  'status',
  'verified_by_gateway',
  'receipt',
  'customer_masked',
  'manual_reason',
];

/** Phone numbers are only ever the stored masked copy; the full number is not available to this code. */
export function toCsv(rows: ExportRow[]): string {
  const lines = [CSV_HEADER.join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.day,
        nairobiTime(r.created_at),
        r.ref,
        r.attendant_name,
        r.amount,
        r.status,
        r.status === 'succeeded' ? 'yes' : 'no',
        r.status === 'succeeded' ? r.receipt : null,
        r.phone_masked,
        r.manual_reason,
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}
