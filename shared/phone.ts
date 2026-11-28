/**
 * Kenyan mobile numbers, shared by the Worker and the app.
 * Accepts 07XXXXXXXX, 01XXXXXXXX, 2547XXXXXXXX and 2541XXXXXXXX (a leading + and spaces are ignored)
 * and normalises to 2547XXXXXXXX / 2541XXXXXXXX, the form the gateway expects.
 */
export function normalisePhone(input: string): string | null {
  const s = input.replace(/[\s-]/g, '');
  let m = /^0([17]\d{8})$/.exec(s);
  if (m) return `254${m[1]}`;
  m = /^\+?254([17]\d{8})$/.exec(s);
  if (m) return `254${m[1]}`;
  return null;
}

export type PhoneCheck =
  | { state: 'empty' }
  | { state: 'partial'; hint: 'start' | 'more' }
  | { state: 'invalid'; hint: 'start' | 'length' }
  | { state: 'valid'; normalised: string };

/** Live validation while digits are typed on the keypad. */
export function checkPhoneInput(digits: string): PhoneCheck {
  if (digits === '') return { state: 'empty' };
  const full = normalisePhone(digits);
  if (full) return { state: 'valid', normalised: full };
  // Could this still become a valid number?
  const prefixes = ['07', '01', '2547', '2541'];
  const startsOk = prefixes.some((p) => p.startsWith(digits) || digits.startsWith(p));
  if (!startsOk) return { state: 'invalid', hint: 'start' };
  const target = digits.startsWith('254') ? 12 : 10;
  if (digits.length < target) return { state: 'partial', hint: digits.length < 2 ? 'start' : 'more' };
  return { state: 'invalid', hint: 'length' };
}

/** 254712345678 -> "0712 345 678": grouped so the customer can read it back. */
export function groupPhone(normalised: string): string {
  const local = `0${normalised.slice(3)}`;
  return `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}`;
}

/** Groups whatever has been typed so far, for the keypad display. */
export function groupPartial(digits: string): string {
  if (digits.startsWith('254')) {
    return [digits.slice(0, 3), digits.slice(3, 6), digits.slice(6, 9), digits.slice(9)].filter(Boolean).join(' ');
  }
  return [digits.slice(0, 4), digits.slice(4, 7), digits.slice(7)].filter(Boolean).join(' ');
}

/** 254712345678 -> "07** *** 678". Not reversible; the only form shown in lists, exports and logs. */
export function maskPhone(normalised: string): string {
  return `0${normalised.slice(3, 4)}** *** ${normalised.slice(-3)}`;
}
