import type { D1Migration } from 'cloudflare:test';
import type { Env as KioskEnv } from '../worker/env';

declare global {
  namespace Cloudflare {
    interface Env extends KioskEnv {
      TEST_MIGRATIONS: D1Migration[];
      TEST_SEED: string;
    }
  }
}
