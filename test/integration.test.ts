import { describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { gracefulShutdown } from '../src/plugin';

describe('graceful shutdown over HTTP', () => {
  test('does not count native static route preparation and closes the listener before cleanup', async () => {
    const preShutdownStarted = Promise.withResolvers<void>();
    const finishPreShutdown = Promise.withResolvers<void>();
    const events: string[] = [];
    const plugin = gracefulShutdown({
      signals: [],
      preShutdown: async () => {
        preShutdownStarted.resolve();
        await finishPreShutdown.promise;
      },
      onShutdown: ({ activeRequestCount }) => {
        events.push(`cleanup:${activeRequestCount}`);
      },
      finally: ({ outcome }) => {
        events.push(`finally:${outcome}`);
      },
    });
    const app = new Elysia().use(plugin).get('/health', 'ok');

    expect(plugin.decorator.gracefulShutdown.store.activeRequestCount).toBe(0);

    app.listen({ hostname: '127.0.0.1', port: 0 });
    const server = app.server!;
    const url = new URL('/health', server.url);

    try {
      expect(plugin.decorator.gracefulShutdown.store.activeRequestCount).toBe(0);
      const response = await fetch(url);
      expect(await response.text()).toBe('ok');

      const shutdown = plugin.decorator.gracefulShutdown.runShutdown('manual');
      await preShutdownStarted.promise;

      await expect(fetch(url)).rejects.toBeInstanceOf(Error);
      expect(events).toEqual([]);

      finishPreShutdown.resolve();
      await shutdown;

      expect(events).toEqual(['cleanup:0', 'finally:completed']);
      expect(app.server).toBeNull();
      expect(plugin.decorator.gracefulShutdown.store.activeRequestCount).toBe(0);
    } finally {
      finishPreShutdown.resolve();
      if (app.server) await app.stop(true);
    }
  });

  test('drains requests that return early from onRequest', async () => {
    const counts: number[] = [];
    const plugin = gracefulShutdown({
      signals: [],
      onShutdown: ({ activeRequestCount }) => {
        counts.push(activeRequestCount);
      },
    });
    const app = new Elysia()
      .use(plugin)
      .onRequest(({ request }) => {
        if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
      })
      .get('/', () => 'ok')
      .listen({ hostname: '127.0.0.1', port: 0 });
    const server = app.server!;

    try {
      const responses = await Promise.all(Array.from({ length: 3 }, () => fetch(server.url, { method: 'OPTIONS' })));
      expect(responses.map((response) => response.status)).toEqual([204, 204, 204]);

      await plugin.decorator.gracefulShutdown.runShutdown('manual');

      expect(counts).toEqual([0]);
      expect(plugin.decorator.gracefulShutdown.store.activeRequestCount).toBe(0);
      expect(app.server).toBeNull();
    } finally {
      if (app.server) await app.stop(true);
    }
  });

  test('drains parent routes when installed through another plugin', async () => {
    const counts: number[] = [];
    const plugin = gracefulShutdown({
      signals: [],
      onShutdown: ({ activeRequestCount }) => {
        counts.push(activeRequestCount);
      },
    });
    const app = new Elysia()
      .use(new Elysia().use(plugin))
      .get('/', () => 'ok')
      .listen({ hostname: '127.0.0.1', port: 0 });
    const server = app.server!;

    try {
      expect(await (await fetch(server.url)).text()).toBe('ok');
      await plugin.decorator.gracefulShutdown.runShutdown('manual');

      expect(counts).toEqual([0]);
      expect(plugin.decorator.gracefulShutdown.store.activeRequestCount).toBe(0);
      expect(app.server).toBeNull();
    } finally {
      if (app.server) await app.stop(true);
    }
  });

  test('drains routes registered before the shutdown plugin', async () => {
    const counts: number[] = [];
    const plugin = gracefulShutdown({
      signals: [],
      onShutdown: ({ activeRequestCount }) => {
        counts.push(activeRequestCount);
      },
    });
    const app = new Elysia()
      .get('/', () => 'ok')
      .use(plugin)
      .listen({ hostname: '127.0.0.1', port: 0 });
    const server = app.server!;

    try {
      expect(await (await fetch(server.url)).text()).toBe('ok');
      await plugin.decorator.gracefulShutdown.runShutdown('manual');

      expect(counts).toEqual([0]);
      expect(plugin.decorator.gracefulShutdown.store.activeRequestCount).toBe(0);
      expect(app.server).toBeNull();
    } finally {
      if (app.server) await app.stop(true);
    }
  });

  test('waits for a ReadableStream response to finish before destroying its resources', async () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let resourceClosed = false;
    const events: string[] = [];
    const plugin = gracefulShutdown({
      signals: [],
      onShutdown: ({ activeRequestCount }) => {
        resourceClosed = true;
        events.push(`cleanup:${activeRequestCount}`);
      },
      finally: () => {
        events.push('finally');
      },
    });
    const app = new Elysia()
      .use(plugin)
      .get(
        '/',
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(stream) {
                controller = stream;
                stream.enqueue(new TextEncoder().encode('first\n'));
              },
            }),
          ),
      )
      .onStop(() => {
        events.push('stop');
      })
      .listen({ hostname: '127.0.0.1', port: 0 });
    const server = app.server!;

    try {
      const response = await fetch(server.url);
      const body = response.text();
      expect(server.pendingRequests).toBe(1);
      expect(plugin.decorator.gracefulShutdown.store.activeRequestCount).toBe(1);

      const shutdown = plugin.decorator.gracefulShutdown.runShutdown('manual');
      await Bun.sleep(20);

      expect(resourceClosed).toBe(false);
      expect(events).toEqual([]);
      controller!.enqueue(new TextEncoder().encode('last\n'));
      events.push('stream:end');
      controller!.close();
      controller = undefined;

      expect(await body).toBe('first\nlast\n');
      await shutdown;

      expect(events).toEqual(['stream:end', 'cleanup:0', 'stop', 'finally']);
      expect(plugin.decorator.gracefulShutdown.store.activeRequestCount).toBe(0);
      expect(app.server).toBeNull();
    } finally {
      controller?.close();
      if (app.server) await app.stop(true);
    }
  });

  test('shares one shutdown promise across repeated signals and manual calls', async () => {
    const preShutdownStarted = Promise.withResolvers<void>();
    const finishPreShutdown = Promise.withResolvers<void>();
    const events: string[] = [];
    const originalListeners = process.listenerCount('SIGUSR2');
    const plugin = gracefulShutdown({
      signals: ['SIGUSR2'],
      preShutdown: async () => {
        events.push('pre');
        preShutdownStarted.resolve();
        await finishPreShutdown.promise;
      },
      onShutdown: ({ reason, signal }) => {
        events.push(`cleanup:${reason}:${signal}`);
      },
      finally: () => {
        events.push('finally');
      },
    });
    const app = new Elysia()
      .use(plugin)
      .get('/', () => 'ok')
      .onStop(() => {
        events.push('stop');
      })
      .listen({ hostname: '127.0.0.1', port: 0 });

    try {
      process.emit('SIGUSR2');
      await preShutdownStarted.promise;
      process.emit('SIGUSR2');

      const shutdown = plugin.decorator.gracefulShutdown.runShutdown('manual');
      expect(plugin.decorator.gracefulShutdown.runShutdown('manual')).toBe(shutdown);
      expect(events).toEqual(['pre']);

      finishPreShutdown.resolve();
      await shutdown;

      expect(events).toEqual(['pre', 'cleanup:signal:SIGUSR2', 'stop', 'finally']);
      expect(plugin.decorator.gracefulShutdown.runShutdown('manual')).toBe(shutdown);
      expect(process.listenerCount('SIGUSR2')).toBe(originalListeners);
      expect(app.server).toBeNull();
    } finally {
      finishPreShutdown.resolve();
      if (app.server) await app.stop(true);
    }
  });

  test.each([true, false])('waits for a disconnected handler before closing shared resources (aot=%s)', async (aot) => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const preparing = Promise.withResolvers<void>();
    const events: string[] = [];
    const app = new Elysia({ aot })
      .get('/work', async () => {
        entered.resolve();
        await resume.promise;
        events.push('handler finished');
        return 'ok';
      })
      .use(
        new Elysia().use(
          gracefulShutdown({
            signals: [],
            timeout: 2_000,
            preShutdown: () => preparing.resolve(),
            onShutdown: () => {
              events.push('resources closed');
            },
          }),
        ),
      )
      .listen({ hostname: '127.0.0.1', port: 0 });
    const client = new AbortController();

    try {
      const request = fetch(new URL('/work', app.server!.url), { signal: client.signal }).catch(() => undefined);
      await entered.promise;
      client.abort();
      await request;
      const shutdown = app.decorator.gracefulShutdown.runShutdown();
      await preparing.promise;
      await Bun.sleep(15);
      expect(events).toEqual([]);
      resume.resolve();
      await shutdown;
      expect(events).toEqual(['handler finished', 'resources closed']);
      expect(app.decorator.gracefulShutdown.store.outcome).toBe('completed');
    } finally {
      resume.resolve();
      if (app.server) await app.stop(true);
    }
  });

  test('drains a registered stream producer after its client disconnects', async () => {
    const producing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const events: string[] = [];
    const app = new Elysia()
      .use(
        gracefulShutdown({
          signals: [],
          onShutdown: () => {
            events.push('cleanup');
          },
        }),
      )
      .get('/feed', async function* ({ gracefulShutdown }) {
        const finished = Promise.withResolvers<void>();
        gracefulShutdown.store.trackHandler(finished.promise);
        try {
          yield 'first';
          producing.resolve();
          await resume.promise;
        } finally {
          events.push('producer finished');
          finished.resolve();
        }
      })
      .listen({ hostname: '127.0.0.1', port: 0 });
    const client = new AbortController();

    try {
      const response = await fetch(new URL('/feed', app.server!.url), { signal: client.signal });
      const body = response.text().catch(() => undefined);
      await producing.promise;
      client.abort();
      await body;
      const shutdown = app.decorator.gracefulShutdown.runShutdown();
      await Bun.sleep(15);
      expect(events).toEqual([]);
      resume.resolve();
      await shutdown;
      expect(events).toEqual(['producer finished', 'cleanup']);
      expect(app.decorator.gracefulShutdown.store.outcome).toBe('completed');
    } finally {
      resume.resolve();
      client.abort();
      if (app.server) await app.stop(true);
    }
  });

  test('finishes at the deadline even while a disconnected handler is still running', async () => {
    const handlerStarted = Promise.withResolvers<void>();
    const finishHandler = Promise.withResolvers<void>();
    const events: string[] = [];
    const plugin = gracefulShutdown({
      signals: [],
      timeout: 40,
      onShutdown: () => {
        events.push('cleanup');
      },
      finally: ({ outcome }) => {
        events.push(`finally:${outcome}`);
      },
    });
    const app = new Elysia()
      .use(plugin)
      .get('/', async () => {
        handlerStarted.resolve();
        await finishHandler.promise;
        events.push('handler:end');
        return 'ok';
      })
      .onStop(() => {
        events.push('stop');
      })
      .listen({ hostname: '127.0.0.1', port: 0 });
    const server = app.server!;

    try {
      const body = fetch(server.url)
        .then((response) => response.text())
        .then(
          () => 'completed',
          () => 'disconnected',
        );
      await handlerStarted.promise;
      const shutdown = plugin.decorator.gracefulShutdown.runShutdown('manual');
      const result = await Promise.race([shutdown.then(() => 'stopped'), Bun.sleep(1_000).then(() => 'still-running')]);

      expect(result).toBe('stopped');
      expect(await body).toBe('disconnected');
      expect(events.filter((event) => event !== 'stop')).toEqual(['finally:timed_out']);

      finishHandler.resolve();
      await server.stop(true);
      await Bun.sleep(0);

      // Bun patch releases differ on when socket closure releases Elysia's onStop.
      expect(events.filter((event) => event !== 'stop')).toEqual(['finally:timed_out', 'handler:end']);
      expect(events.filter((event) => event === 'stop')).toHaveLength(1);
      expect(app.server).toBeNull();
    } finally {
      finishHandler.resolve();
      if (app.server) await app.stop(true);
    }
  });

  test('does not start cleanup when a synchronous handler overruns the drain deadline', async () => {
    const handlerStarted = Promise.withResolvers<void>();
    const events: string[] = [];
    const plugin = gracefulShutdown({
      signals: [],
      timeout: 1_000,
      drainTimeout: 20,
      onShutdown: () => {
        events.push('cleanup');
      },
      onError: ({ phase, error }) => {
        events.push(`${phase}:${(error as Error).message}`);
      },
      finally: ({ outcome }) => {
        events.push(`finally:${outcome}`);
      },
    });
    const app = new Elysia()
      .use(plugin)
      .get('/', async () => {
        handlerStarted.resolve();
        await Bun.sleep(5);
        const finishAt = performance.now() + 120;
        while (performance.now() < finishAt) {}
        return 'ok';
      })
      .listen({ hostname: '127.0.0.1', port: 0 });
    const server = app.server!;

    try {
      const response = fetch(server.url)
        .then((result) => result.text())
        .catch(() => 'disconnected');
      await handlerStarted.promise;

      await plugin.decorator.gracefulShutdown.runShutdown('manual');
      await response;

      expect(events).toEqual(['timeout:Request draining timed out after 20ms', 'finally:timed_out']);
    } finally {
      if (app.server) await app.stop(true);
    }
  });

  test('accepts a zero drain budget when the server drained during preShutdown', async () => {
    const events: string[] = [];
    const plugin = gracefulShutdown({
      signals: [],
      timeout: 1_000,
      drainTimeout: 0,
      preShutdown: () => Bun.sleep(10),
      onShutdown: () => {
        events.push('cleanup');
      },
      finally: ({ outcome }) => {
        events.push(`finally:${outcome}`);
      },
    });
    const app = new Elysia()
      .use(plugin)
      .get('/', () => 'ok')
      .listen({ hostname: '127.0.0.1', port: 0 });

    try {
      await plugin.decorator.gracefulShutdown.runShutdown('manual');

      expect(events).toEqual(['cleanup', 'finally:completed']);
      expect(app.server).toBeNull();
    } finally {
      if (app.server) await app.stop(true);
    }
  });

  test.each(['timeout', 'drainTimeout'] as const)(
    '%s force-closes an unfinished response without starting cleanup',
    async (budget) => {
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      let cancelled = false;
      const events: string[] = [];
      const plugin = gracefulShutdown({
        signals: [],
        timeout: budget === 'timeout' ? 40 : 500,
        drainTimeout: budget === 'drainTimeout' ? 40 : undefined,
        onShutdown: () => {
          events.push('cleanup');
        },
        onError: ({ phase }) => {
          events.push(`error:${phase}`);
        },
        finally: ({ state, outcome, abortSignal }) => {
          events.push(`finally:${state}:${outcome}:${abortSignal.aborted}`);
        },
      });
      const app = new Elysia()
        .use(plugin)
        .get(
          '/',
          () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(stream) {
                  controller = stream;
                  stream.enqueue(new TextEncoder().encode('first\n'));
                },
                cancel() {
                  cancelled = true;
                },
              }),
            ),
        )
        .onStop(() => {
          events.push('stop');
        })
        .listen({ hostname: '127.0.0.1', port: 0 });
      const server = app.server!;

      try {
        const response = await fetch(server.url);
        const body = response.text().then(
          () => 'completed',
          () => 'disconnected',
        );
        const shutdown = plugin.decorator.gracefulShutdown.runShutdown('manual');
        const result = await Promise.race([
          shutdown.then(() => 'stopped'),
          Bun.sleep(1_000).then(() => 'still-running'),
        ]);

        expect(result).toBe('stopped');
        expect(await body).toBe('disconnected');
        await server.stop(true);
        await Bun.sleep(0);

        expect(events).toContain('error:timeout');
        expect(events).toContain('finally:completed:timed_out:true');
        expect(events).not.toContain('cleanup');
        expect(events.filter((event) => event === 'stop')).toHaveLength(1);
        expect(app.server).toBeNull();
        expect(plugin.decorator.gracefulShutdown.store.toContext().outcome).toBe('timed_out');
      } finally {
        if (!cancelled) controller?.close();
        if (app.server) await app.stop(true);
      }
    },
  );
});
