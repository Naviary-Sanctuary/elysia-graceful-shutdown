import { describe, expect, test } from 'bun:test';

describe('graceful shutdown process lifecycle', () => {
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
