import { Elysia } from 'elysia';
import type { GracefulShutdownOptions } from './types/index.js';
import { GracefulShutdownLifecycle } from './core/shutdown.js';

export function gracefulShutdown(options: GracefulShutdownOptions = {}) {
  const store = new GracefulShutdownLifecycle(options);

  return new Elysia({ name: 'graceful-shutdown' })
    .decorate('gracefulShutdown', {
      options: store.options,
      store,
      runShutdown: store.run.bind(store),
    })
    .wrap((dispatch) => (request: Request) => store.trackHandler(dispatch(request)))
    .onStart((app) => {
      store.attach(app);
      if (app.config.aot !== false || !app.server) return;

      // Elysia's dynamic dispatcher bypasses wrap() and is replaced when lazy modules compile.
      const server = app.server;
      const reload = server.reload.bind(server);
      server.reload = (options) => {
        const dispatch = app.fetch;
        if (options.fetch !== dispatch) return reload(options);
        return reload({
          ...options,
          fetch: (request) => store.trackHandler(dispatch(request)),
        });
      };
      server.reload({ fetch: app.fetch });
    })
    .onStop((app) => {
      // During managed shutdown the listeners stay until finally has finished.
      if (store.state === 'idle') store.detach(app);
    });
}
