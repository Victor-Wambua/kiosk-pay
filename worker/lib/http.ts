import type { ContentfulStatusCode } from 'hono/utils/http-status';

export class ApiError extends Error {
  constructor(
    public status: ContentfulStatusCode,
    public code: string,
    message: string,
    public field?: string,
    public retryAfter?: number,
  ) {
    super(message);
  }
}

export function errorBody(e: ApiError) {
  return {
    error: {
      code: e.code,
      message: e.message,
      ...(e.field ? { field: e.field } : {}),
    },
  };
}

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new ApiError(400, 'invalid_json', 'Body is not JSON.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new ApiError(400, 'invalid_json', 'Body must be an object.');
  return body as Record<string, unknown>;
}

export function str(
  body: Record<string, unknown>,
  name: string,
  opts: { min?: number; max?: number; optional?: boolean } = {},
): string {
  const v = body[name];
  if (v === undefined || v === null || v === '') {
    if (opts.optional) return '';
    throw new ApiError(422, 'validation_error', `${name} is required.`, name);
  }
  if (typeof v !== 'string') throw new ApiError(422, 'validation_error', `${name} must be text.`, name);
  const t = v.trim();
  if (t.length < (opts.min ?? 1) || t.length > (opts.max ?? 200))
    throw new ApiError(
      422,
      'validation_error',
      `${name} must be ${opts.min ?? 1}-${opts.max ?? 200} characters.`,
      name,
    );
  return t;
}

/** Client idempotency keys: 16-64 characters of letters, digits and dashes (a UUID fits). */
export function clientKey(body: Record<string, unknown>, name: string): string {
  const v = body[name];
  if (typeof v !== 'string' || !/^[A-Za-z0-9-]{16,64}$/.test(v))
    throw new ApiError(422, 'validation_error', `${name} must be 16-64 letters, digits or dashes.`, name);
  return v;
}
