import { buildApp } from './app';
import { runCron } from './cron';
import type { Env } from './env';
import { httpGateway } from './gateway/http';
import type { Deps } from './types';

const deps: Deps = {
  gateway: (cfg) => httpGateway(cfg.gatewayUrl, cfg.gatewaySecretKey),
  now: () => Date.now(),
};

const app = buildApp(deps);

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runCron(env, deps).then(() => undefined));
  },
} satisfies ExportedHandler<Env>;
