import { describe, expect, it } from 'vitest';
import { checkAmount, formatKes, pressAmountDigit } from '../shared/money';
import { checkPhoneInput, groupPartial, groupPhone, maskPhone, normalisePhone } from '../shared/phone';
import { addDays, nairobiDate, nairobiDayBounds, nairobiHour, nairobiTime } from '../shared/time';

describe('phone numbers', () => {
  it('accepts the three local forms and normalises them', () => {
    expect(normalisePhone('0712345678')).toBe('254712345678');
    expect(normalisePhone('0112345678')).toBe('254112345678');
    expect(normalisePhone('254712345678')).toBe('254712345678');
    expect(normalisePhone('+254 712 345 678')).toBe('254712345678');
  });

  it('rejects anything else', () => {
    for (const bad of [
      '',
      '071234567',
      '07123456789',
      '0812345678',
      '255712345678',
      '2540712345678',
      'abc',
      '07a2345678',
    ]) {
      expect(normalisePhone(bad)).toBeNull();
    }
  });

  it('validates live while typing', () => {
    expect(checkPhoneInput('')).toEqual({ state: 'empty' });
    expect(checkPhoneInput('0')).toEqual({ state: 'partial', hint: 'start' });
    expect(checkPhoneInput('0712')).toEqual({ state: 'partial', hint: 'more' });
    expect(checkPhoneInput('08')).toEqual({ state: 'invalid', hint: 'start' });
    expect(checkPhoneInput('3')).toEqual({ state: 'invalid', hint: 'start' });
    expect(checkPhoneInput('0712345678')).toEqual({
      state: 'valid',
      normalised: '254712345678',
    });
    expect(checkPhoneInput('2547123')).toEqual({
      state: 'partial',
      hint: 'more',
    });
    expect(checkPhoneInput('254712345678')).toEqual({
      state: 'valid',
      normalised: '254712345678',
    });
  });

  it('groups numbers so a customer can read them back, and masks for lists', () => {
    expect(groupPhone('254712345678')).toBe('0712 345 678');
    expect(groupPartial('07123')).toBe('0712 3');
    expect(groupPartial('2547123')).toBe('254 712 3');
    expect(maskPhone('254712345678')).toBe('07** *** 678');
    expect(maskPhone('254712345678')).not.toContain('2345');
  });
});

describe('amounts', () => {
  it('builds whole-shilling amounts from the keypad', () => {
    expect(pressAmountDigit('', '0', 50000)).toBe('');
    expect(pressAmountDigit('', '5', 50000)).toBe('5');
    expect(pressAmountDigit('5', '0', 50000)).toBe('50');
    expect(pressAmountDigit('5000', '1', 50000)).toBe('5000'); // 50,001 is over the limit
    expect(pressAmountDigit('12', '.', 50000)).toBe('12');
  });

  it('checks limits and asks for a confirm step above the threshold', () => {
    expect(checkAmount('', 50000, 5000)).toEqual({
      ok: false,
      reason: 'empty',
    });
    expect(checkAmount(0, 50000, 5000)).toEqual({
      ok: false,
      reason: 'too_small',
    });
    expect(checkAmount(10.5, 50000, 5000)).toEqual({
      ok: false,
      reason: 'not_whole',
    });
    expect(checkAmount('10.5', 50000, 5000)).toEqual({
      ok: false,
      reason: 'not_whole',
    });
    expect(checkAmount(50001, 50000, 5000)).toEqual({
      ok: false,
      reason: 'too_large',
    });
    expect(checkAmount(5000, 50000, 5000)).toEqual({
      ok: true,
      amount: 5000,
      needsConfirm: false,
    });
    expect(checkAmount('5001', 50000, 5000)).toEqual({
      ok: true,
      amount: 5001,
      needsConfirm: true,
    });
  });

  it('formats with thousands separators', () => {
    expect(formatKes(12500)).toBe('12,500');
  });
});

describe('Nairobi time', () => {
  it('puts day boundaries at Nairobi midnight (21:00 UTC)', () => {
    expect(nairobiDate(Date.parse('2026-11-28T20:59:59.999Z'))).toBe('2026-11-28');
    expect(nairobiDate(Date.parse('2026-11-28T21:00:00.000Z'))).toBe('2026-11-29');
    expect(nairobiDayBounds('2026-11-29')).toEqual({
      start: Date.parse('2026-11-28T21:00:00Z'),
      end: Date.parse('2026-11-29T21:00:00Z'),
    });
    expect(nairobiHour(Date.parse('2026-11-28T21:30:00Z'))).toBe(0);
    expect(nairobiTime(Date.parse('2026-11-28T09:05:00Z'))).toBe('12:05');
  });

  it('agrees with the IANA zone', () => {
    const t = Date.parse('2026-11-28T22:15:00Z');
    const viaIntl = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Nairobi',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(t);
    expect(nairobiDate(t)).toBe(viaIntl);
  });

  it('adds days across month ends', () => {
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });
});
