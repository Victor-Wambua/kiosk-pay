import { readFileSync } from 'node:fs';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  const seed = readFileSync('./seed/demo.sql', 'utf8');
  return {
    plugins: [
      cloudflareTest({
        main: './worker/index.ts',
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          // Fake values for tests only. Real secrets are set with `wrangler secret put`.
          bindings: {
            TEST_MIGRATIONS: migrations,
            TEST_SEED: seed,
            GATEWAY_URL: 'http://gateway.test',
            GATEWAY_SECRET_KEY: 'sk_test_fake_gateway_key',
            SESSION_SECRET: 'test-session-secret-0123456789abcdef',
            PIN_PEPPER: 'test-pin-pepper-0123456789',
            DATA_SECRET: 'test-data-secret-0123456789abcdef',
            SETUP_TOKEN: 'test-setup-token-0123456789',
            DEMO_MODE: 'true',
          },
        },
      }),
    ],
    test: {
      include: ['test/**/*.test.ts'],
      setupFiles: ['./test/setup.ts'],
    },
  };
});
