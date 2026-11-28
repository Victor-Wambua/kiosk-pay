export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  // vars
  GATEWAY_URL?: string;
  DEMO_MODE?: string;
  IDLE_LOCK_SECONDS?: string;
  // secrets
  GATEWAY_SECRET_KEY?: string;
  SESSION_SECRET?: string;
  PIN_PEPPER?: string;
  DATA_SECRET?: string;
  /** Optional. Lets the first owner create the shop on a deployment without demo data. */
  SETUP_TOKEN?: string;
}

/**
 * What the gateway at GATEWAY_URL is, judged from its address only. The deployed mock gateway and local stubs
 * send nothing to Safaricom. The sandbox instance can send a real prompt to a real phone. Anything else is treated
 * as unknown and gets the strongest warning.
 */
export type GatewayKind = 'mock' | 'sandbox' | 'unknown';

export interface Config {
  gatewayUrl: string;
  gatewayKind: GatewayKind;
  gatewaySecretKey: string;
  sessionSecret: string;
  pinPepper: string;
  dataSecret: string;
  setupToken: string | null;
  demoMode: boolean;
  idleLockMs: number;
  /** Names of required settings that are missing (never their values). */
  problems: string[];
}

export function gatewayKind(url: string): GatewayKind {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return 'unknown';
  }
  if (host === 'gateway-sbx.victorwambua004.workers.dev') return 'sandbox';
  if (host === 'mpesa-gateway.victorwambua004.workers.dev') return 'mock';
  if (host === 'localhost' || host === '127.0.0.1' || host.endsWith('.test')) return 'mock';
  return 'unknown';
}

export function loadConfig(env: Env): Config {
  const problems: string[] = [];
  const need = (name: keyof Env, minLength = 1): string => {
    const v = env[name];
    if (typeof v !== 'string' || v.length < minLength) {
      problems.push(name);
      return '';
    }
    return v;
  };
  const gatewayUrl = need('GATEWAY_URL').replace(/\/+$/, '');
  const idle = Number(env.IDLE_LOCK_SECONDS ?? '180');
  return {
    gatewayUrl,
    gatewayKind: gatewayKind(gatewayUrl),
    gatewaySecretKey: need('GATEWAY_SECRET_KEY'),
    sessionSecret: need('SESSION_SECRET', 32),
    pinPepper: need('PIN_PEPPER', 16),
    dataSecret: need('DATA_SECRET', 32),
    setupToken: env.SETUP_TOKEN && env.SETUP_TOKEN.length >= 16 ? env.SETUP_TOKEN : null,
    demoMode: env.DEMO_MODE === 'true',
    idleLockMs: (Number.isInteger(idle) && idle >= 30 && idle <= 3600 ? idle : 180) * 1000,
    problems,
  };
}
