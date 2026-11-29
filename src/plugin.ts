import { Elysia } from 'elysia';
import type { GracefulShutdownController, GracefulShutdownOptions } from './types/index.js';
import { GracefulShutdownLifecycle } from './core/shutdown.js';

export function gracefulShutdown(options: GracefulShutdownOptions = {}) {
  const store = new GracefulShutdownLifecycle(options);
  const controller: GracefulShutdownController = Object.freeze({
    options: store.options,
    store: Object.freeze({
      get state() {
        return store.state;
      },
      get reason() {
        return store.reason;
      },
      get signal() {
        return store.signal;
      },
      get startedAt() {
        return store.startedAt;
      },
      get activeRequestCount() {
        return store.activeRequestCount;
      },
      get outcome() {
        return store.outcome;
      },
      trackHandler: store.trackHandler.bind(store),
      toContext: store.toContext.bind(store),
    }),
    assertAttached: store.assertAttached.bind(store),
    runShutdown: store.run.bind(store),
  });

  return new Elysia({ name: 'graceful-shutdown' })
    .decorate('gracefulShutdown', controller)
    .wrap((dispatch) => (request: Request) => store.trackHandler(dispatch(request)))
    .onStart((app) => {
      store.attach(app);
      const server = app.server;
      if (!server) return;
      const upgrade = server.upgrade.bind(server);
      server.upgrade = (request, options) => {
        const data = options?.data;
        if (
          data &&
          typeof data === 'object' &&
          'gracefulShutdown' in data &&
          data.gracefulShutdown === app.decorator.gracefulShutdown
        ) {
          // Elysia's Bun event dispatcher discards the promises returned by these per-socket callbacks.
          (['open', 'message', 'drain', 'close'] as const).forEach((event) => {
            const callback: unknown = Reflect.get(data, event);
            if (typeof callback === 'function') {
              Reflect.set(data, event, function (this: unknown, ...args: unknown[]) {
                return store.trackHandler(Reflect.apply(callback, this, args));
              });
            }
          });
        }
        return upgrade(request, options);
      };

      if (app.config.aot !== false) return;
      // Elysia's dynamic dispatcher bypasses wrap() and is replaced when lazy modules compile.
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
