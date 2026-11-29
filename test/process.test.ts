import { describe, expect, test } from 'bun:test';

describe('graceful shutdown process lifecycle', () => {
  test('SIGTERM drains connected and disconnected clients before closing shared resources', async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        '-e',
        `
          import { Elysia } from 'elysia';
          import { gracefulShutdown } from './src/plugin.ts';

          const count = 24;
          const accepted = Promise.withResolvers();
          const peersClosed = Promise.withResolvers();
          const connected = Promise.withResolvers();
          const disconnected = Promise.withResolvers();
          const clients = Array.from({ length: count }, () => new AbortController());
          let entered = 0, finished = 0, cancelled = 0;

          const app = new Elysia()
            .use(gracefulShutdown({
              timeout: 3_000,
              preShutdown: () => connected.resolve(),
              onShutdown: () => console.log('cleaned:' + finished),
              finally: ({ outcome }) => console.log('outcome:' + outcome),
            }))
            .get('/:id', async ({ params, request }) => {
              if (++entered === count) accepted.resolve();
              const id = Number(params.id);
              if (id % 2 === 0) {
                request.signal.addEventListener('abort', () => {
                  if (++cancelled === count / 2) peersClosed.resolve();
                }, { once: true });
                await disconnected.promise;
              } else {
                await connected.promise;
              }
              finished++;
              return 'ok';
            })
            .listen({ hostname: '127.0.0.1', port: 0 });

          const url = app.server.url;
          const requests = clients.map((client, id) =>
            fetch(new URL(String(id), url), { signal: client.signal, keepalive: false })
              .then(response => response.text(), () => 'disconnected')
          );
          await accepted.promise;
          clients.forEach((client, id) => { if (id % 2 === 0) client.abort(); });
          await peersClosed.promise;
          console.log('READY');
          const results = await Promise.all(requests);
          const refused = await fetch(url, { keepalive: false }).then(() => false, () => true);
          console.log('requests:' + results.filter(result => result === 'ok').length + ':refused:' + refused);
          disconnected.resolve();
          await app.decorator.gracefulShutdown.runShutdown();
          console.log('disconnected:' + cancelled);
        `,
      ],
      { cwd: `${import.meta.dir}/..`, stdout: 'pipe', stderr: 'pipe', timeout: 6_000, killSignal: 'SIGKILL' },
    );
    const output = child.stdout.getReader();
    try {
      const ready = await output.read();
      output.releaseLock();
      expect(new TextDecoder().decode(ready.value)).toBe('READY\n');
      child.kill('SIGTERM');
      expect(await child.exited).toBe(0);
      const log = new TextDecoder().decode(Buffer.concat(await Array.fromAsync(child.stdout)));
      expect(log.trim().split('\n')).toEqual([
        'requests:12:refused:true',
        'cleaned:24',
        'outcome:completed',
        'disconnected:12',
      ]);
      expect(await new Response(child.stderr).text()).toBe('');
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      await child.exited;
    }
  }, 8_000);

  test('handles an actual SIGTERM and lets the process exit naturally', async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        '-e',
        `
          import { Elysia } from 'elysia';
          import { gracefulShutdown } from './src/plugin.ts';

          new Elysia()
            .use(gracefulShutdown({
              preShutdown: ({ reason, signal }) => console.log('pre:' + reason + ':' + signal),
              onShutdown: ({ activeRequestCount }) => console.log('cleanup:' + activeRequestCount),
              finally: ({ outcome }) => console.log('finally:' + outcome),
            }))
            .get('/', () => 'ok')
            .onStop(() => console.log('stop'))
            .listen({ hostname: '127.0.0.1', port: 0 });

          console.log('READY');
        `,
      ],
      {
        cwd: `${import.meta.dir}/..`,
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const output = child.stdout.getReader();

    try {
      const ready = await output.read();
      expect(new TextDecoder().decode(ready.value)).toBe('READY\n');
      output.releaseLock();

      child.kill('SIGTERM');
      const exited = await Promise.race([child.exited, Bun.sleep(1_000).then(() => 'still-running')]);

      expect(exited).toBe(0);
      const remaining = await Array.fromAsync(child.stdout);
      expect(new TextDecoder().decode(Buffer.concat(remaining))).toBe(
        'pre:signal:SIGTERM\ncleanup:0\nstop\nfinally:completed\n',
      );
      expect(await new Response(child.stderr).text()).toBe('');
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      await child.exited;
    }
  });

  test('does not leave a drain timer keeping the process alive after the overall deadline', async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        '-e',
        `
          import { Elysia } from 'elysia';
          import { gracefulShutdown } from './src/plugin.ts';

          const app = new Elysia()
            .use(gracefulShutdown({
              timeout: 1_000,
              drainTimeout: 1_000,
              preShutdown: () => Bun.sleep(800),
              onShutdown: () => console.log('UNEXPECTED_CLEANUP'),
              finally: ({ outcome }) => console.log('FINAL:' + outcome),
            }))
            .get('/', () => new Response(new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('open stream'));
              },
            })))
            .listen({ hostname: '127.0.0.1', port: 0 });

          const response = await fetch(app.server.url);
          void response.text().catch(() => {});
          console.log('READY');
        `,
      ],
      {
        cwd: `${import.meta.dir}/..`,
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const output = child.stdout.getReader();

    try {
      const ready = await output.read();
      expect(new TextDecoder().decode(ready.value)).toBe('READY\n');

      child.kill('SIGTERM');
      const finalized = await output.read();
      expect(new TextDecoder().decode(finalized.value)).toBe('FINAL:timed_out\n');
      output.releaseLock();

      const exited = await Promise.race([child.exited, Bun.sleep(500).then(() => 'still-running')]);

      expect(exited).toBe(0);
      const remaining = await Array.fromAsync(child.stdout);
      expect(new TextDecoder().decode(Buffer.concat(remaining))).toBe('');
      expect(await new Response(child.stderr).text()).toBe('');
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      await child.exited;
    }
  });
});
