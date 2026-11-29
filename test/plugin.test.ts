import { describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { gracefulShutdown } from '../src/index.js';

describe('gracefulShutdown configuration', () => {
  test.each([-1, NaN, Infinity, 1.5, 2_147_483_648])('rejects invalid timeout %s', (value) => {
    expect(() => gracefulShutdown({ timeout: value })).toThrow('timeouts must be integers');
    expect(() => gracefulShutdown({ drainTimeout: value })).toThrow('timeouts must be integers');
  });

  test('validates the drain budget against the effective deadline', () => {
    expect(() => gracefulShutdown({ drainTimeout: 31_000 })).toThrow('drainTimeout must be less than');
    expect(() => gracefulShutdown({ timeout: 10, drainTimeout: 11 })).toThrow('drainTimeout must be less than');
    const plugin = gracefulShutdown({ timeout: 10 });
    expect(plugin.decorator.gracefulShutdown.options.drainTimeout).toBe(10);
    expect(() => gracefulShutdown({ timeout: 0, drainTimeout: 0 })).not.toThrow();
  });

  test('rejects uncatchable signals and deduplicates listeners', () => {
    expect(() => gracefulShutdown({ signals: ['SIGKILL'] })).toThrow('unsupported shutdown signal');
    expect(() => gracefulShutdown({ signals: ['SIGSTOP'] })).toThrow('unsupported shutdown signal');
    const plugin = gracefulShutdown({ signals: ['SIGTERM', 'SIGTERM'] });
    expect(plugin.decorator.gracefulShutdown.options.signals).toEqual(['SIGTERM']);
  });

  test('does not install request hooks or count compiled static responses', () => {
    const plugin = gracefulShutdown({ signals: [] });
    new Elysia().use(plugin).get('/health', 'ok');
    expect(plugin.event.request ?? []).toHaveLength(0);
    expect(plugin.event.afterResponse ?? []).toHaveLength(0);
    expect(plugin.decorator.gracefulShutdown.store.activeRequestCount).toBe(0);
  });

  test('rejects manual shutdown before listen without consuming the lifecycle', async () => {
    const plugin = gracefulShutdown({ signals: [] });
    await expect(plugin.decorator.gracefulShutdown.runShutdown()).rejects.toThrow('call app.listen()');
    expect(plugin.decorator.gracefulShutdown.store.state).toBe('idle');
  });

  test('closes a second server that tries to use the same plugin and preserves the first server', async () => {
    const originalListeners = process.listenerCount('SIGUSR2');
    const plugin = gracefulShutdown({ signals: ['SIGUSR2'] });
    const listen = { hostname: '127.0.0.1', port: 0 };
    const first = new Elysia()
      .use(plugin)
      .get('/', () => 'first')
      .listen(listen);
    let rejectedUrl: URL;
    const secondStopped = Promise.withResolvers<void>();
    const second = new Elysia()
      .onStart(({ server }) => {
        rejectedUrl = server!.url;
      })
      .use(plugin)
      .onStop(() => secondStopped.resolve())
      .get('/', () => 'second');

    try {
      expect(() => second.listen(listen)).toThrow('create a separate plugin for each server');
      await expect(fetch(rejectedUrl!)).rejects.toBeInstanceOf(Error);
      await secondStopped.promise;
      expect(second.server).toBeNull();
      expect(await (await fetch(first.server!.url)).text()).toBe('first');
      expect(process.listenerCount('SIGUSR2')).toBe(originalListeners + 1);
      process.emit('SIGUSR2');
      await plugin.decorator.gracefulShutdown.runShutdown();
      expect(plugin.decorator.gracefulShutdown.store.reason).toBe('signal');
      expect(process.listenerCount('SIGUSR2')).toBe(originalListeners);
    } finally {
      if (second.server) await second.stop(true);
      if (first.server) await first.stop(true);
    }
  });

  test('releases the port if a completed lifecycle is asked to listen again', async () => {
    let url: URL;
    const listen = { hostname: '127.0.0.1', port: 0 };
    const app = new Elysia()
      .onStart(({ server }) => {
        url = server!.url;
      })
      .use(gracefulShutdown({ signals: [] }))
      .listen(listen);

    try {
      await app.decorator.gracefulShutdown.runShutdown();
      expect(() => app.listen(listen)).toThrow('cannot be restarted');
      await expect(fetch(url!)).rejects.toBeInstanceOf(Error);
    } finally {
      if (app.server) await app.stop(true);
    }
  });

  test('keeps the original server and its signal listener when the same app listens twice', async () => {
    const originalListeners = process.listenerCount('SIGUSR2');
    const listen = { hostname: '127.0.0.1', port: 0 };
    const app = new Elysia().use(gracefulShutdown({ signals: ['SIGUSR2'] })).get('/', 'first');
    const originalListen = app.listen;
    app.listen(listen);
    const first = app.server!;
    try {
      expect(() => app.listen(listen)).toThrow('already listening');
      expect(() => originalListen(listen)).toThrow('already listening');
      expect(app.server).toBe(first);
      expect(await (await fetch(first.url)).text()).toBe('first');
      expect(process.listenerCount('SIGUSR2')).toBe(originalListeners + 1);
      process.emit('SIGUSR2');
      await app.decorator.gracefulShutdown.runShutdown();
      expect(app.decorator.gracefulShutdown.store.reason).toBe('signal');
      expect(app.server).toBeNull();
      expect(process.listenerCount('SIGUSR2')).toBe(originalListeners);
    } finally {
      await first.stop(true);
      if (app.server) await app.stop(true);
    }
  });

  test('escalates a direct stop, releases listeners, and can listen again when it is finished', async () => {
    const originalListeners = process.listenerCount('SIGUSR2');
    let stops = 0;
    const listen = { hostname: '127.0.0.1', port: 0 };
    const app = new Elysia()
      .onStop(() => {
        stops++;
        if (stops === 1) expect(() => originalListen(listen)).toThrow('already listening');
      })
      .use(gracefulShutdown({ signals: ['SIGUSR2'] }))
      .get(
        '/stream',
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array([1]));
              },
            }),
          ),
      );
    const { listen: originalListen, stop: originalStop } = app;
    app.listen(listen);
    try {
      const response = await fetch(new URL('/stream', app.server!.url));
      const body = response.text().catch(() => 'closed');
      const stopping = originalStop(false);
      expect(() => app.listen(listen)).toThrow('already listening');
      await app.stop(true);
      await stopping;
      expect(await body).toBe('closed');
      expect(stops).toBe(1);
      expect(app.server).toBeNull();
      expect(app.decorator.gracefulShutdown.store.state).toBe('idle');
      expect(process.listenerCount('SIGUSR2')).toBe(originalListeners);
      originalListen(listen);
      expect(process.listenerCount('SIGUSR2')).toBe(originalListeners + 1);
      await app.decorator.gracefulShutdown.runShutdown();
      expect(stops).toBe(2);
      expect(process.listenerCount('SIGUSR2')).toBe(originalListeners);
    } finally {
      if (app.server) await app.stop(true);
    }
  });

  test('runs native onStop once when an external stop overlaps a signal and a drain timeout', async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let stops = 0;
    let url: URL;
    const listen = { hostname: '127.0.0.1', port: 0 };
    const app = new Elysia()
      .onStart(({ server }) => {
        url = server!.url;
      })
      .use(gracefulShutdown({ signals: ['SIGUSR2'], timeout: 1_000, drainTimeout: 10 }))
      .get('/', async () => {
        started.resolve();
        await finish.promise;
        return 'ok';
      })
      .onStop(() => {
        stops++;
      });
    const { listen: originalListen, stop: originalStop } = app;
    app.listen(listen);
    const first = app.server!;
    try {
      const response = fetch(app.server!.url).then(
        (result) => result.text(),
        () => 'closed',
      );
      await started.promise;
      const direct = originalStop(false);
      process.emit('SIGUSR2');
      expect(() => originalListen(listen)).toThrow('cannot be restarted');
      expect(app.server).toBe(first);
      await expect(fetch(url!)).rejects.toBeInstanceOf(Error);
      await app.decorator.gracefulShutdown.runShutdown();
      expect(app.decorator.gracefulShutdown.store.outcome).toBe('timed_out');
      expect(() => originalListen(listen)).toThrow('cannot be restarted');
      expect(app.server).toBe(first);
      await expect(fetch(url!)).rejects.toBeInstanceOf(Error);
      finish.resolve();
      await direct;
      await response;
      expect(stops).toBe(1);
    } finally {
      finish.resolve();
      if (app.server) await app.stop(true);
    }
  });

  test('leaves the Bun lifecycle for other Elysia apps independent', async () => {
    const listen = { hostname: '127.0.0.1', port: 0 };
    const managed = new Elysia().use(gracefulShutdown({ signals: [] })).listen(listen);
    const independent = new Elysia().get('/', 'independent');
    try {
      await managed.decorator.gracefulShutdown.runShutdown();
      independent.listen(listen);
      expect(await (await fetch(independent.server!.url)).text()).toBe('independent');
      await independent.stop();
      expect(independent.server).toBeNull();
    } finally {
      if (managed.server) await managed.stop(true);
      if (independent.server) await independent.stop(true);
    }
  });

  test('releases its listener when an earlier native onStop callback throws', async () => {
    const originalListeners = process.listenerCount('SIGUSR2');
    const app = new Elysia()
      .onStop(() => {
        throw new Error('native stop hook failed');
      })
      .use(gracefulShutdown({ signals: ['SIGUSR2'] }))
      .listen({ hostname: '127.0.0.1', port: 0 });
    await expect(app.stop(true)).rejects.toThrow('native stop hook failed');
    expect(app.server).toBeNull();
    expect(app.decorator.gracefulShutdown.store.state).toBe('idle');
    expect(process.listenerCount('SIGUSR2')).toBe(originalListeners);
  });

  test('reports a concurrent direct stop failure to both callers and releases its signal listener', async () => {
    const originalListeners = process.listenerCount('SIGUSR2');
    const errors: unknown[] = [];
    const failure = new Error('external onStop failed');
    const app = new Elysia()
      .onStop(() => {
        throw failure;
      })
      .use(
        gracefulShutdown({
          signals: ['SIGUSR2'],
          onError: ({ error }) => {
            errors.push(error);
          },
        }),
      )
      .listen({ hostname: '127.0.0.1', port: 0 });
    const failed = app.stop().catch((error: unknown) => error);
    process.emit('SIGUSR2');
    await app.decorator.gracefulShutdown.runShutdown();
    expect(await failed).toBe(failure);
    expect(app.decorator.gracefulShutdown.store.outcome).toBe('failed');
    expect(errors).toEqual([failure]);
    expect(process.listenerCount('SIGUSR2')).toBe(originalListeners);
  });

  test('attaches a lazy plugin after its module resolves before listen', async () => {
    const plugin = gracefulShutdown({ signals: [] });
    const app = new Elysia().use(Promise.resolve(plugin));
    await app.modules;
    app.listen({ hostname: '127.0.0.1', port: 0 });

    try {
      await app.decorator.gracefulShutdown.runShutdown();
      expect(app.decorator.gracefulShutdown.store.outcome).toBe('completed');
      expect(app.server).toBeNull();
    } finally {
      if (app.server) await app.stop(true);
    }
  });
});
