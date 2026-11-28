import { fromB64, hmacHex, randomBytes, timingSafeEqual, toB64 } from './crypto';

/**
 * PIN hashing: PBKDF2-SHA256 (WebCrypto, native in the Workers runtime) over HMAC-SHA256(PIN_PEPPER, pin), with a
 * random 16-byte salt per user.
 *
 * Why these numbers (see docs/DECISIONS.md for the measurements): a 6-digit PIN has only 1,000,000 values, so no
 * affordable work factor makes an offline guess slow; the pepper, which lives in a Worker secret and not in D1, is
 * what protects a leaked database, and the attempt limits protect the live login. The iteration count is kept small
 * enough to fit the free plan's 10 ms CPU budget with room for the rest of the request: 20,000 iterations measured
 * about 1.7 ms on an Apple M4 in Node, and the Workers runtime refuses more than 100,000.
 */
export const PIN_ITERATIONS = 20_000;

export function isValidPin(pin: unknown): pin is string {
  return typeof pin === 'string' && /^\d{6}$/.test(pin);
}

async function derive(pepper: string, pin: string, salt: Uint8Array, iterations: number): Promise<string> {
  const peppered = await hmacHex(pepper, `pin:v1:${pin}`);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(peppered), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return toB64(new Uint8Array(bits));
}

export interface PinHash {
  hash: string;
  salt: string;
  iterations: number;
}

export async function hashPin(pepper: string, pin: string, iterations = PIN_ITERATIONS): Promise<PinHash> {
  const salt = randomBytes(16);
  return {
    hash: await derive(pepper, pin, salt, iterations),
    salt: toB64(salt),
    iterations,
  };
}

export async function verifyPin(pepper: string, pin: string, stored: PinHash): Promise<boolean> {
  const got = await derive(pepper, pin, fromB64(stored.salt), stored.iterations);
  return timingSafeEqual(got, stored.hash);
}

/** PINs that are too easy to guess: all one digit, or a straight run up or down. */
export function isWeakPin(pin: string): boolean {
  if (/^(\d)\1{5}$/.test(pin)) return true;
  const runs = ['0123456789', '9876543210'];
  return runs.some((r) => r.includes(pin));
}
