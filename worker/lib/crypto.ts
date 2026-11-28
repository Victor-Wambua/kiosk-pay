const enc = new TextEncoder();
const dec = new TextDecoder();

export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

export function toB64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function fromB64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

export function randomId(prefix: string, bytes = 12): string {
  return `${prefix}_${toHex(randomBytes(bytes))}`;
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

export async function hmacHex(secret: string, message: string): Promise<string> {
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(message));
  return toHex(new Uint8Array(sig));
}

export async function sha256Hex(message: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(message));
  return toHex(new Uint8Array(d));
}

/** Constant-time string comparison. */
export function timingSafeEqual(a: string, b: string): boolean {
  const ea = enc.encode(a);
  const eb = enc.encode(b);
  let diff = ea.length ^ eb.length;
  const n = Math.max(ea.length, eb.length);
  for (let i = 0; i < n; i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

/** Keyed hash of a normalised phone number: lookups and rate limits without storing the number. */
export function hashPhone(dataSecret: string, normalised: string): Promise<string> {
  return hmacHex(dataSecret, `phone-hash:v1:${normalised}`);
}

const aesKeys = new Map<string, Promise<CryptoKey>>();

/** AES-256-GCM key derived from DATA_SECRET with HKDF, separate from the phone-hash key by its info label. */
function aesKey(dataSecret: string): Promise<CryptoKey> {
  let k = aesKeys.get(dataSecret);
  if (!k) {
    k = (async () => {
      const base = await crypto.subtle.importKey('raw', enc.encode(dataSecret), 'HKDF', false, ['deriveKey']);
      return crypto.subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: enc.encode('kiosk-pay'),
          info: enc.encode('phone-encryption:v1'),
        },
        base,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );
    })();
    aesKeys.set(dataSecret, k);
  }
  return k;
}

/** Returns "v1.<iv b64>.<ciphertext b64>". `aad` binds the ciphertext to its row so it cannot be moved. */
export async function encryptText(dataSecret: string, plain: string, aad: string): Promise<string> {
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(aad) },
    await aesKey(dataSecret),
    enc.encode(plain),
  );
  return `v1.${toB64(iv)}.${toB64(new Uint8Array(ct))}`;
}

export async function decryptText(dataSecret: string, blob: string, aad: string): Promise<string> {
  const [v, ivB64, ctB64] = blob.split('.');
  if (v !== 'v1' || !ivB64 || !ctB64) throw new Error('bad ciphertext');
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(ivB64), additionalData: enc.encode(aad) },
    await aesKey(dataSecret),
    fromB64(ctB64),
  );
  return dec.decode(pt);
}

/** JSON with sorted keys, so equal request bodies hash equally. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}
