import type { Config, Env } from './env';
import type { GatewayClient } from './gateway/types';

export interface Deps {
  gateway(cfg: Config): GatewayClient;
  now(): number;
}

export interface ShopRow {
  id: string;
  name: string;
  fallback_kind: 'till' | 'paybill' | null;
  fallback_number: string | null;
  fallback_account: string | null;
  max_sale_kes: number;
  confirm_above_kes: number;
  next_ref: number;
  created_at: number;
}

export interface UserRow {
  id: string;
  shop_id: string;
  name: string;
  role: 'owner' | 'attendant';
  pin_hash: string | null;
  pin_salt: string | null;
  pin_iterations: number | null;
  active: number;
  failed_count: number;
  locked_until: number;
  created_at: number;
}

export interface Auth {
  sessionId: string;
  user: UserRow;
  shop: ShopRow;
}

export type AppEnv = {
  Bindings: Env;
  Variables: { cfg: Config; deps: Deps; auth: Auth; ipHash: string };
};
