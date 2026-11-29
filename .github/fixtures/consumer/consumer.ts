import { Elysia } from 'elysia';
import { gracefulShutdown } from 'elysia-graceful-shutdown';

export const app = new Elysia()
  .use(gracefulShutdown({ signals: [] as const }))
  .get('/', ({ gracefulShutdown }) => gracefulShutdown.store.state);
export type App = typeof app;
export const controller = app.decorator.gracefulShutdown;

app.listen({ hostname: '127.0.0.1', port: 0 }, controller.assertAttached);
try {
  if ((await (await fetch(app.server!.url)).text()) !== 'idle') throw new Error('Unexpected HTTP response');
  if (!Object.isFrozen(controller.options) || !Object.isFrozen(controller.options.signals)) {
    throw new Error('The resolved shutdown configuration is mutable');
  }
  if ('attach' in controller.store || 'detach' in controller.store || 'run' in controller.store) {
    throw new Error('The public store exposes internal lifecycle operations');
  }
  await controller.runShutdown();
  if (controller.store.outcome !== 'completed' || app.server) throw new Error('Server did not shut down cleanly');
} finally {
  if (app.server) await app.stop(true);
}
