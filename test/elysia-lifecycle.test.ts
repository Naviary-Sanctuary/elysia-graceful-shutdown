import { describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { gracefulShutdown } from '../src/index.js';

const listen = { hostname: '127.0.0.1', port: 0 };

describe('Elysia lifecycle integration', () => {
  test.each(['open', 'message', 'close'] as const)(
    'drains an async WebSocket %s callback after disconnect',
    async (event) => {
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const preparing = Promise.withResolvers<void>();
      const events: string[] = [];
      const app = new Elysia()
        .use(
          gracefulShutdown({
            signals: [],
            preShutdown: () => preparing.resolve(),
            onShutdown: () => {
              events.push('cleanup');
            },
          }),
        )
        .ws('/socket', {
          [event]: async () => {
            entered.resolve();
            await resume.promise;
            events.push('callback finished');
          },
        })
        .listen(listen);
      const socket = new WebSocket(new URL('/socket', app.server!.url).href.replace('http:', 'ws:'));
      const disconnected = new Promise<Event>((resolve) => socket.addEventListener('close', resolve, { once: true }));

      try {
        await new Promise<Event>((resolve) => socket.addEventListener('open', resolve, { once: true }));
        if (event === 'message') socket.send('work');
        if (event === 'close') socket.close();
        await entered.promise;
        socket.close();
        await disconnected;
        const shutdown = app.decorator.gracefulShutdown.runShutdown();
        await preparing.promise;
        await Bun.sleep(15);
        expect(events).toEqual([]);

        resume.resolve();
        await shutdown;
        expect(events).toEqual(['callback finished', 'cleanup']);
        expect(app.decorator.gracefulShutdown.store.outcome).toBe('completed');
      } finally {
        resume.resolve();
        socket.close();
        if (app.server) await app.stop(true);
      }
    },
  );

  test('skips cleanup when a WebSocket close callback started by preShutdown outlives the drain budget', async () => {
    const resume = Promise.withResolvers<void>();
    const events: string[] = [];
    let closeSocket: (() => void) | undefined;
    const app = new Elysia()
      .use(
        gracefulShutdown({
          signals: [],
          timeout: 2_000,
          drainTimeout: 60,
          preShutdown: () => closeSocket?.(),
          onShutdown: () => {
            events.push('cleanup');
          },
        }),
      )
      .ws('/socket', {
        open: (socket) => {
          closeSocket = () => socket.close();
        },
        close: async () => {
          events.push('closing');
          await resume.promise;
          events.push('finished');
        },
      })
      .listen(listen);
    const socket = new WebSocket(new URL('/socket', app.server!.url).href.replace('http:', 'ws:'));
    try {
      await new Promise<Event>((resolve) => socket.addEventListener('open', resolve, { once: true }));
      await app.decorator.gracefulShutdown.runShutdown();
      expect(events).toEqual(['closing']);
      expect(app.decorator.gracefulShutdown.store.outcome).toBe('timed_out');
    } finally {
      resume.resolve();
      socket.close();
      if (app.server) await app.stop(true);
    }
  });

  test('preserves WebSocket response and error handling', async () => {
    const failure = new Error('message failed');
    const errors: unknown[] = [];
    const app = new Elysia()
      .use(gracefulShutdown({ signals: [] }))
      .ws('/socket', {
        message: async (_socket, data) => {
          if (data === 'fail') throw failure;
          return data;
        },
        error: ({ error }) => {
          errors.push(error);
          return 'recovered';
        },
      })
      .listen(listen);
    const socket = new WebSocket(new URL('/socket', app.server!.url).href.replace('http:', 'ws:'));
    try {
      await new Promise<Event>((resolve) => socket.addEventListener('open', resolve, { once: true }));
      const echo = new Promise<MessageEvent>((resolve) => socket.addEventListener('message', resolve, { once: true }));
      socket.send('hello');
      expect((await echo).data).toBe('hello');
      const recovered = new Promise<MessageEvent>((resolve) =>
        socket.addEventListener('message', resolve, { once: true }),
      );
      socket.send('fail');
      expect((await recovered).data).toBe('recovered');
      expect(errors).toEqual([failure]);
    } finally {
      socket.close();
      await app.stop(true);
    }
  });

  test.each(['group', 'guard', 'nested plugin in group'] as const)(
    'rejects startup synchronously when shutdown was installed only inside a %s',
    async (scope) => {
      const plugin = gracefulShutdown({ signals: [] });
      const root = new Elysia();
      if (scope === 'group') root.group('/api', (group) => group.use(plugin).get('/health', 'ok'));
      else if (scope === 'guard') root.guard({}, (guard) => guard.use(plugin).get('/health', 'ok'));
      else root.group('/api', (group) => group.use(new Elysia().use(plugin)).get('/health', 'ok'));

      try {
        expect(() => root.listen(listen, plugin.decorator.gracefulShutdown.assertAttached)).toThrow(
          /group\(\).*guard\(\)/,
        );
        await expect(plugin.decorator.gracefulShutdown.runShutdown()).rejects.toThrow('outside group() and guard()');
      } finally {
        if (root.server) await root.stop(true);
      }
    },
  );

  test('a listening app can verify shutdown before announcing readiness with grouped and guarded routes', async () => {
    const cleanup: string[] = [];
    const ready: URL[] = [];
    const app = new Elysia()
      .use(
        gracefulShutdown({
          signals: [],
          onShutdown: () => {
            cleanup.push('done');
          },
        }),
      )
      .group('/api', (group) => group.guard({}, (guard) => guard.get('/health', 'ok')));
    try {
      app.listen(listen, (server) => {
        app.decorator.gracefulShutdown.assertAttached(server);
        ready.push(server.url);
      });
      expect(ready).toEqual([app.server!.url]);
      expect(await (await fetch(new URL('/api/health', app.server!.url))).text()).toBe('ok');
      await app.decorator.gracefulShutdown.runShutdown();
      expect(cleanup).toEqual(['done']);
      expect(app.server).toBeNull();
    } finally {
      if (app.server) await app.stop(true);
    }
  });

  test('attachment validation preserves both the managed server and an unrelated listener', async () => {
    const plugin = gracefulShutdown({ signals: [] });
    const { assertAttached } = plugin.decorator.gracefulShutdown;
    const app = new Elysia().use(plugin).get('/', () => 'managed');
    const other = new Elysia().get('/', () => 'other');
    try {
      app.listen(listen, assertAttached);
      other.listen(listen);
      expect(() => assertAttached(other.server!)).toThrow();
      expect(await (await fetch(app.server!.url)).text()).toBe('managed');
      expect(await (await fetch(other.server!.url)).text()).toBe('other');
      await plugin.decorator.gracefulShutdown.runShutdown();
      expect(await (await fetch(other.server!.url)).text()).toBe('other');
    } finally {
      if (app.server) await app.stop(true);
      if (other.server) await other.stop(true);
    }
  });
});
