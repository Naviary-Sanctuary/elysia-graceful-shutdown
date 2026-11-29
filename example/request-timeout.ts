import { Elysia } from 'elysia';
import { gracefulShutdown } from '../src';

const app = new Elysia()
  .use(
    gracefulShutdown({
      signals: ['SIGINT', 'SIGTERM'],
      timeout: 6_000,
      drainTimeout: 3_000,
      preShutdown: ({ signal, activeRequestCount }) => {
        console.log('[graceful-shutdown] preShutdown', {
          signal,
          activeRequestCount,
        });
      },
      onShutdown: async ({ reason, activeRequestCount }) => {
        console.log('[graceful-shutdown] onShutdown', {
          reason,
          activeRequestCount,
        });

        await Bun.sleep(300);
      },
      finally: ({ state, outcome, abortSignal, activeRequestCount }) => {
        console.log('[graceful-shutdown] finally', {
          state,
          outcome,
          aborted: abortSignal.aborted,
          activeRequestCount,
        });
      },
      onError: ({ phase, signal, error }) => {
        console.error('[graceful-shutdown] error', {
          phase,
          signal,
          error,
        });
      },
    }),
  )
  .get('/', () => {
    return {
      ok: true,
      message: 'use /slow/10000, then press Ctrl+C before it finishes',
    };
  })
  .get('/slow/:ms', async ({ params, gracefulShutdown }) => {
    const duration = Number(params.ms);

    console.log('[request] slow:start', {
      duration,
      activeRequestCount: gracefulShutdown.store.activeRequestCount,
      state: gracefulShutdown.store.state,
    });

    await Bun.sleep(duration);

    console.log('[request] slow:end', {
      duration,
      activeRequestCount: gracefulShutdown.store.activeRequestCount,
      state: gracefulShutdown.store.state,
    });

    return {
      done: true,
      duration,
      state: gracefulShutdown.store.state,
      activeRequestCount: gracefulShutdown.store.activeRequestCount,
    };
  });

app.listen(3000, app.decorator.gracefulShutdown.assertAttached);

console.log('request timeout example listening on http://localhost:3000');
console.log('timeout is set to 6000ms');
console.log('drainTimeout is set to 3000ms');
console.log('1) In terminal A: curl http://localhost:3000/slow/10000');
console.log('2) Before it finishes, press Ctrl+C in this terminal');
console.log('3) After about 3 seconds, draining times out and the client connection closes');
console.log('4) onShutdown is skipped; finally logs outcome: timed_out and aborted: true');
console.log('5) The overall 6-second deadline also bounds hooks and finalization');
console.log('6) Bun may let the server-side /slow handler finish after its connection closes');
console.log('The listener closes as soon as shutdown starts; inspect terminal logs, not an HTTP status route.');
