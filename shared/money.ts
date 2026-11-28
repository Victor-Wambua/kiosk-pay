/** Whole Kenyan shillings only. */

export const GATEWAY_MAX_KES = 150_000;
export const DEFAULT_MAX_SALE_KES = 50_000;

/** Adds a keypad digit to an amount string, refusing leading zeros and anything past `max`. */
export function pressAmountDigit(current: string, digit: string, max: number): string {
  if (!/^\d$/.test(digit)) return current;
  if (current === '' && digit === '0') return current;
  const next = current + digit;
  return Number(next) > max ? current : next;
}

export type AmountCheck =
  | { ok: true; amount: number; needsConfirm: boolean }
  | { ok: false; reason: 'empty' | 'not_whole' | 'too_small' | 'too_large' };

/** Validates an amount against the shop's limits. `confirmAbove` triggers the extra confirm step. */
export function checkAmount(input: unknown, max: number, confirmAbove: number): AmountCheck {
  if (input === '' || input === null || input === undefined) return { ok: false, reason: 'empty' };
  const n = typeof input === 'number' ? input : typeof input === 'string' && /^\d+$/.test(input) ? Number(input) : NaN;
  if (!Number.isFinite(n) || !Number.isInteger(n)) return { ok: false, reason: 'not_whole' };
  if (n < 1) return { ok: false, reason: 'too_small' };
  if (n > max) return { ok: false, reason: 'too_large' };
  return { ok: true, amount: n, needsConfirm: n > confirmAbove };
}

const fmt = new Intl.NumberFormat('en-KE', { maximumFractionDigits: 0 });

/** 12500 -> "12,500". */
export function formatKes(n: number): string {
  return fmt.format(n);
}
