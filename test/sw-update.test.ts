import { describe, expect, it } from 'vitest';
import { watchForUpdate } from '../web/src/swUpdate';

function fakes(controlled: boolean) {
  const listeners: Record<string, (() => void)[]> = {};
  const on = (type: string, l: () => void) => (listeners[type] ??= []).push(l);
  let updates = 0;
  const doc = { visibilityState: 'visible' as DocumentVisibilityState, addEventListener: on };
  const container = { controller: controlled ? ({} as ServiceWorker) : null, addEventListener: on };
  const reg = { update: async () => void updates++ };
  return { listeners, doc, container, reg, updates: () => updates };
}

describe('update bar trigger (reused from duka-storefront)', () => {
  it('announces once when a new worker replaces the one that controlled the page', () => {
    const f = fakes(true);
    let n = 0;
    watchForUpdate(f.container, f.reg, () => n++, f.doc);
    f.listeners.controllerchange!.forEach((l) => l());
    f.listeners.controllerchange!.forEach((l) => l());
    expect(n).toBe(1);
  });

  it('does not treat a first install as an update, and checks again when the tab is shown', () => {
    const f = fakes(false);
    let n = 0;
    watchForUpdate(f.container, f.reg, () => n++, f.doc);
    f.listeners.controllerchange!.forEach((l) => l());
    expect(n).toBe(0);
    f.listeners.visibilitychange!.forEach((l) => l());
    expect(f.updates()).toBe(1);
  });
});
