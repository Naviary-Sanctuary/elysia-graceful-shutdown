import { describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { createConnection, type Socket } from 'node:net';
import { Elysia } from 'elysia';
import { gracefulShutdown } from '../src/index.js';

describe('zero drain timeout', () => {
  test.each([
    { connection: 'no connection', completed: true },
    { connection: 'an incomplete HTTP request', completed: false },
  ])('reads the native drain result with $connection', async ({ completed }) => {
    let cleaned = false;
    const errors: unknown[] = [];
    const app = new Elysia()
      .use(
        gracefulShutdown({
          signals: [],
          timeout: 1_000,
          drainTimeout: 0,
          onShutdown: () => {
            cleaned = true;
          },
          onError: ({ error }) => {
            errors.push(error);
          },
        }),
      )
      .get('/', 'ok')
      .listen({ hostname: '127.0.0.1', port: 0 });
    const server = app.server!;
    let socket: Socket | undefined;

    try {
      if (!completed) {
        socket = createConnection(server.port!, '127.0.0.1');
        await once(socket, 'connect', { signal: AbortSignal.timeout(2_000) });
        socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nX-Pending: ');
        // Wait for a separate connection to be served while the first request is incomplete.
        const response = await fetch(server.url, { keepalive: false, signal: AbortSignal.timeout(2_000) });
        expect(await response.text()).toBe('ok');
      }
      expect(server.pendingRequests).toBe(0);
      expect(server.pendingWebSockets).toBe(0);

      const { store, runShutdown } = app.decorator.gracefulShutdown;
      await runShutdown();
      expect(store.outcome).toBe(completed ? 'completed' : 'timed_out');
      expect(cleaned).toBe(completed);
      expect(errors).toEqual(completed ? [] : [new Error('Request draining timed out after 0ms')]);
    } finally {
      socket?.destroy();
      if (app.server) await app.stop(true);
    }
  });
});
