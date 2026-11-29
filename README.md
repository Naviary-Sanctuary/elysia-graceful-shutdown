# elysia-graceful-shutdown

Graceful shutdown for **Elysia ^1.4.29** applications running on **Bun 1.4.0 or newer**.

The plugin closes the server listener, waits for connections to drain and
running Elysia handlers to finish, then runs cleanup. One overall deadline
applies to both signal-driven and manual shutdown.
Node.js and other Elysia runtime adapters are not supported.

Bun 1.4.0 is required because it supports forcing active connections closed
with `server.stop(true)` after graceful `server.stop(false)` has started.
See the [Bun 1.4 server shutdown changes](https://bun.com/blog/bun-v1.4#server-stop-now-closes-idle-connections-and-waits-for-in-flight-requests).

## Installation

To install the 1.0 release candidate from this checkout, run
`bun install --frozen-lockfile` and `bun pm pack` in the plugin repository.
Then install the resulting archive in the consuming application.

```bash
bun add 'elysia@^1.4.29' /path/to/elysia-graceful-shutdown-1.0.0-rc.1.tgz
```

The plugin uses your app's installation of Elysia. In npm workspaces, align
Elysia versions across apps or use `npm install --install-strategy=nested`
when apps require different versions.

## Usage

```typescript
import { Elysia } from 'elysia';
import { gracefulShutdown } from 'elysia-graceful-shutdown';

const app = new Elysia()
  .use(
    gracefulShutdown({
      signals: ['SIGTERM', 'SIGINT'],
      timeout: 30_000,
      drainTimeout: 10_000,
      preShutdown: ({ activeRequestCount }) => {
        console.log('shutdown started', { activeRequestCount });
      },
      onShutdown: ({ activeRequestCount }) => {
        console.log('HTTP requests finished; clean up application resources', {
          activeRequestCount,
        });
      },
      onError: ({ phase, error }) => {
        console.error('shutdown failed', { phase, error });
      },
      finally: ({ state, outcome }) => {
        console.log('shutdown finished', { state, outcome });
      },
    }),
  )
  .get('/', () => 'hello');

app.listen(3000, app.decorator.gracefulShutdown.assertAttached);
```

Install the plugin on the application that calls `.listen()`, either directly
or through a plugin composed with the root's `.use()`. Register grouped and
guarded routes on that application. Elysia scopes `.group()` and `.guard()`
callbacks to routes and drops their server start and stop hooks.
Pass `assertAttached` as the listen callback to verify the server's
registration at startup, before reporting readiness. It throws synchronously
if that server did not run the plugin's start hook. Elysia opens the listener
before this callback. If your application catches the startup error and keeps
running, call `await app.stop(true)` to close that listener.

```typescript
const app = new Elysia().use(gracefulShutdown()).group('/api', (api) => api.get('/health', () => 'ok'));
app.listen(3000, app.decorator.gracefulShutdown.assertAttached);
```

Create a fresh plugin for each server. If you use Elysia dispatch wrappers
(`.wrap()`), install the shutdown plugin after them so their async work is
included in the drain. When installing it through an async plugin, finish
loading the modules before starting the listener.

```typescript
const app = new Elysia().use(import('./plugins/shutdown'));
await app.modules;
app.listen(3000);
```

Place resource cleanup in `onShutdown`. For work that outlives an HTTP
response, register its completion Promise with `store.trackHandler()` before
returning the response. The plugin waits for it during draining. Calling
`trackHandler(job)` returns the same Promise, including its result or rejection.
The application owns the job's error handling. For a library object with a
`.then()` method, pass `Promise.resolve(job)` to register a native Promise.
For an async generator or a `ReadableStream` producer that uses shared
resources, a client disconnect can release the socket while the producer is
still awaiting I/O. Register a completion promise before sending the first
chunk to include that work in the plugin's drain budget.

```typescript
app.get('/feed', async function* ({ gracefulShutdown }) {
  const finished = Promise.withResolvers<void>();
  gracefulShutdown.store.trackHandler(finished.promise);
  try {
    yield 'started';
    yield await readNextRecord();
  } finally {
    finished.resolve();
  }
});
```

## Shutdown flow

The first configured signal or `runShutdown()` call starts one shared operation.
Repeated calls return the same promise and do not repeat lifecycle hooks.

1. Change state to `shutting_down` and stop accepting new connections.
2. Run `preShutdown`.
3. Wait for Bun's active connections to close and pending Elysia handler promises to settle, up to `drainTimeout`.
4. Run `onShutdown` only if draining succeeded within the deadline.
5. Call `app.stop()` to invoke Elysia's stop hooks.
6. Run `finally` and finish the shutdown operation.

Elysia invokes native `onStop` callbacks without awaiting their return values.
Use the plugin's `onShutdown` for async cleanup that must finish before
`runShutdown()` returns. After a timeout, a forced server stop can also finish
after `finally`.

The server listener closes before `preShutdown`. New clients may receive a
connection error; the plugin does not promise an HTTP 503 response. A `/status`
route on the same server is unavailable during shutdown. Use lifecycle logs
or an independent monitoring endpoint instead.

Request counts come from Bun's `server.pendingRequests`, so requests handled
by nested Elysia plugins, streaming responses, and unmatched routes are included.
This count does not include open WebSocket connections. Draining waits for
Bun's `server.stop(false)`, which also waits for WebSockets and connections
that have sent an incomplete request. Close WebSockets in `preShutdown` so
they do not hold draining open until `drainTimeout` or the overall deadline.

For Elysia `.ws()` routes, draining also waits for the completion of
`open`, `message`, `drain`, and `close` callbacks after the peer disconnects.
With `aot: false`, register WebSocket routes directly on the listening app.
On Elysia 1.4.29 and 1.4.32, WebSocket handshakes for routes composed through
`.group()`, `.guard()`, or a child plugin failed in the dynamic dispatcher
even in a standalone Elysia app. The default AOT dispatcher handles these routes.
Register work started by `ping`, `pong`, or asynchronous WebSocket error
handlers with `store.trackHandler()` if it must finish before cleanup.
When using a custom Bun WebSocket handler, register its asynchronous work
explicitly as well.

A client can disconnect while its Elysia handler is still running. Draining
also waits for that handler even when `activeRequestCount` is already zero.
Work registered with `store.trackHandler()` during `preShutdown` shares the
same drain deadline, even when the last client has already disconnected.
For custom callbacks registered directly in Bun's `serve.routes`, the app
must track any work that continues after disconnection.

If draining exceeds `drainTimeout`, the plugin aborts cooperative work, forces
active connections closed, skips `onShutdown`, and finishes with outcome
`timed_out`. The plugin starts `finally` and waits for its asynchronous
work until the overall deadline.

If the overall `timeout` expires, the plugin also forces active connections
closed and stops waiting for unfinished hooks. It invokes `finally` once,
but does not wait beyond the deadline for its asynchronous work. Elysia's
native `onStop` can finish later if Bun is still waiting for user handler code.

Closing a connection does not cancel arbitrary JavaScript, database calls,
queued events, or timers. The plugin never calls `process.exit()`. Cooperate
with `abortSignal` and release application-owned resources to let the process
exit naturally.

## Manual shutdown

After the app has started, use the decorator to run the same complete shutdown
flow, including server shutdown and the configured deadlines:

```typescript
const { runShutdown, store } = app.decorator.gracefulShutdown;
await runShutdown();
if (store.outcome !== 'completed') {
  console.error('Shutdown ended with', store.outcome);
}
```

Calling `runShutdown()` before `.listen()` rejects. Calling Elysia's `app.stop()`
directly only performs Elysia's stop lifecycle; use `runShutdown()` when the
plugin's hooks, draining, and deadline are required.
Route application shutdown triggers through `runShutdown()` to preserve hook
order. If a direct `app.stop()` is already in progress when a signal arrives,
Elysia may invoke its own `onStop` hooks before the plugin completes cleanup.

Do not await manual shutdown inside an active request handler: that request
would be waiting for shutdown while shutdown is waiting for the request.
Trigger it from application control code outside the HTTP request lifecycle.

## Options

| Option         | Default                 | Behavior                                                                                                                                      |
| -------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `signals`      | `['SIGTERM', 'SIGINT']` | Process signals that start shutdown. Use `[]` for manual shutdown only.                                                                       |
| `timeout`      | `30_000`                | Overall deadline in milliseconds, including `preShutdown`, draining, `onShutdown`, server stop, and `finally`.                                |
| `drainTimeout` | Effective `timeout`     | Time allowed for HTTP connections, WebSockets, and running Elysia handlers to finish after `preShutdown`. The overall deadline still applies. |
| `preShutdown`  | —                       | Stop producers and schedulers, and close WebSockets.                                                                                          |
| `onShutdown`   | —                       | Clean up resources after all HTTP requests have finished.                                                                                     |
| `onError`      | —                       | Report shutdown errors. Accepts synchronous or asynchronous callbacks.                                                                        |
| `finally`      | —                       | Perform short final logging or finalization once.                                                                                             |

Timeout values must be finite integers between `0` and `2_147_483_647`
milliseconds, and `drainTimeout` must not exceed the effective `timeout`.
Signals are deduplicated; unsupported signals and the uncatchable `SIGKILL`
and `SIGSTOP` are rejected. Invalid options throw when the plugin is created.
Setting `timeout: 5_000` without `drainTimeout` gives draining the same
5-second budget, bounded by the remaining overall deadline.

With `drainTimeout: 0`, pending handlers, HTTP requests, and WebSockets
trigger immediate escalation after `preShutdown`. When those counts are zero,
Bun gets one event-loop turn to confirm the listener drained. This lets an
idle server run cleanup while still detecting an incomplete HTTP request.

### Hook context

`preShutdown`, `onShutdown`, and `finally` receive:

| Field                | Meaning                                                                                      |
| -------------------- | -------------------------------------------------------------------------------------------- |
| `reason`             | `'signal'` or `'manual'`.                                                                    |
| `signal`             | The OS signal that triggered shutdown, if any.                                               |
| `state`              | `'idle'`, `'shutting_down'`, or `'completed'`.                                               |
| `startedAt`          | Shutdown start time as Unix milliseconds.                                                    |
| `activeRequestCount` | Bun's active HTTP request count at this phase.                                               |
| `abortSignal`        | An `AbortSignal` for cooperative cancellation when shutdown can no longer finish gracefully. |
| `outcome`            | `'completed'`, `'timed_out'`, or `'failed'` once the result is known.                        |

The `finally` context contains the outcome at the start of finalization and
`state: 'completed'`. An error or deadline during that hook can change the
result. Read `store.outcome` after awaiting `runShutdown()` for the final
result. At that point `store.state` is `'completed'`.

Pass `abortSignal` to APIs that accept it, and check it before starting later
work in an asynchronous hook:

```typescript
gracefulShutdown({
  onShutdown: async ({ abortSignal }) => {
    abortSignal.throwIfAborted();
    await fetch('https://example.com/worker/stopped', {
      method: 'POST',
      signal: abortSignal,
    });
  },
});
```

A callback already running when a deadline expires cannot be interrupted
without its cooperation. The plugin does not start later cleanup hooks after
a timeout, even if an earlier callback eventually returns.

### Error context

`onError` receives `{ phase, error, signal }`. The `phase` is:

- `shutdown`: `preShutdown` or `onShutdown` failed.
- `stop`: stopping the server failed.
- `timeout`: the drain budget or overall deadline elapsed.
- `finally`: the final hook failed.

Errors thrown or rejected by `onError` are contained so reporting cannot break
server shutdown. The plugin does not await asynchronous error reporters, even
when time remains before the deadline. Use `finally` for final logging that
must be awaited within the remaining shutdown budget.

## Examples

Run with Bun 1.4.0 or newer:

```bash
bun example/basic.ts
bun example/request-drain.ts
bun example/request-timeout.ts
```

Run one example at a time; each listens on port 3000. The examples print
commands and expected outcomes. Inspect the terminal logs during shutdown,
since the HTTP listener is already closed.

## Migrating from 0.2.x

- Install the plugin at the application level. Grouped, guarded, and mounted
  HTTP routes can share the root application's shutdown controller.
- The public controller exposes `options`, `store`, `assertAttached()`, and `runShutdown()`.
  Options are fixed at creation. The store exposes live read-only status,
  `toContext()`, and `trackHandler()`. Use `runShutdown()` to initiate shutdown.
- TypeScript apps that export `typeof app` can emit declaration files. The
  controller and store types are exported as `GracefulShutdownController`
  and `GracefulShutdownStore` from the package root.

## Migrating from 0.1.x

- Bun 1.4.0 or newer is required; unsupported runtimes fail immediately.
- New connections are stopped immediately, so clients should handle connection
  errors instead of relying on a 503 response.
- `drainTimeout` expiry now forces termination and skips `onShutdown`. It no
  longer proceeds with resource cleanup while requests remain active.
- Omitted `drainTimeout` uses the configured `timeout`, rather than always
  waiting 30 seconds.
- `runShutdown('manual')` now shuts down the server as well as running hooks.
- A manual shutdown now reports hook errors through `onError` and
  `store.outcome`. Update callers that previously caught a rejected
  `runShutdown()` promise to check the outcome after awaiting it.
- `timeout` bounds finalization too. Use `outcome` for the result and
  `abortSignal` to cancel work that could otherwise outlive shutdown.
