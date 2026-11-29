import { constants } from 'node:os';
import { isPromise } from 'node:util/types';
import type { AnyElysia } from 'elysia';
import type {
  GracefulShutdownContext,
  GracefulShutdownErrorContext,
  GracefulShutdownOptions,
  GracefulShutdownOutcome,
  GracefulShutdownReason,
  GracefulShutdownResolvedOptions,
  GracefulShutdownState,
  Signal,
} from '../types/index.js';

export class GracefulShutdownLifecycle {
  state: GracefulShutdownState = 'idle';
  reason?: GracefulShutdownReason;
  signal?: Signal;
  startedAt?: number;
  outcome?: GracefulShutdownOutcome;
  readonly options: GracefulShutdownResolvedOptions;
  private readonly timeout: number;
  private readonly drainTimeout: number;
  private readonly signals: readonly Signal[];
  private readonly controller = new AbortController();
  private readonly interrupted = Promise.withResolvers<void>();
  private pendingHandlers = 0;
  private handlersDrained?: () => void;
  private readonly signalHandlers = new Map<Signal, () => void>();
  private app?: Pick<AnyElysia, 'server' | 'stop'>;
  private server?: NonNullable<AnyElysia['server']>;
  private stopping?: Promise<void>;
  private shutdownPromise?: Promise<void>;
  private deadlineAt = Infinity;

  constructor(options: GracefulShutdownOptions = {}) {
    if (typeof Bun === 'undefined' || !Bun.semver.satisfies(Bun.version, '>=1.4.0')) {
      throw new Error('gracefulShutdown requires Bun >= 1.4.0');
    }

    this.timeout = options.timeout ?? 30_000;
    this.drainTimeout = options.drainTimeout ?? this.timeout;
    [this.timeout, this.drainTimeout].forEach((value) => {
      if (!Number.isInteger(value) || value < 0 || value > 2_147_483_647) {
        throw new Error('gracefulShutdown: timeouts must be integers between 0 and 2147483647ms');
      }
    });
    if (this.drainTimeout > this.timeout) {
      throw new Error('gracefulShutdown: drainTimeout must be less than or equal to timeout');
    }

    this.signals = Object.freeze([...new Set<Signal>(options.signals ?? ['SIGTERM', 'SIGINT'])]);
    this.signals.forEach((signal) => {
      if (!Object.hasOwn(constants.signals, signal) || signal === 'SIGKILL' || signal === 'SIGSTOP') {
        throw new Error(`gracefulShutdown: unsupported shutdown signal ${signal}`);
      }
    });
    this.options = Object.freeze({
      ...options,
      signals: this.signals,
      timeout: this.timeout,
      drainTimeout: this.drainTimeout,
    });
  }

  get activeRequestCount() {
    return this.server?.pendingRequests ?? 0;
  }

  assertAttached(server: NonNullable<AnyElysia['server']>): void {
    if (!this.server || this.server !== server || this.app?.server !== server) {
      throw new Error(
        'gracefulShutdown: install the plugin on the listening app with .use(), outside group() and guard() callbacks',
      );
    }
  }

  /** Include a handler or producer's completion in the server drain. */
  trackHandler<T>(result: T): T {
    if (!isPromise(result)) return result;
    this.pendingHandlers++;
    void result
      .finally(() => {
        if (--this.pendingHandlers === 0) this.handlersDrained?.();
      })
      .catch(() => {});
    return result;
  }

  attach(app: Pick<AnyElysia, 'server' | 'stop'> & Partial<Pick<AnyElysia, '~adapter'>>) {
    if ((this.app && this.app !== app) || this.state !== 'idle') {
      // Elysia opens the listener before invoking onStart.
      void app.stop(true).catch((error: unknown) => this.report('stop', error));
      throw new Error(
        this.app !== app
          ? 'gracefulShutdown: create a separate plugin for each server'
          : 'gracefulShutdown: a completed shutdown cannot be restarted',
      );
    }
    if (this.app === app && this.server === app.server) return;
    const adapter = app['~adapter'];
    if (!this.app && adapter) {
      // Even pre-bound listen/stop methods dispatch through the current instance's adapter.
      // Give this app its own lifecycle methods; the Bun adapter is shared by other apps.
      app['~adapter'] = {
        ...adapter,
        listen: (owner) => {
          if (this.state !== 'idle') throw new Error('gracefulShutdown: a managed shutdown cannot be restarted');
          if (owner.server || this.stopping) throw new Error('gracefulShutdown: the app is already listening');
          return adapter.listen(owner);
        },
        stop: (owner, force) => {
          if (this.stopping) {
            if (!force || !owner.server) return this.stopping;
            // Escalate the native stop without invoking Elysia's onStop callbacks twice.
            return Promise.all([this.stopping, owner.server.stop(true)]).then(() => {});
          }
          const stopped = adapter.stop?.(owner, force);
          if (!stopped) return Promise.resolve();
          this.stopping = stopped.finally(() => {
            if (this.state === 'idle' || owner.server) this.stopping = undefined;
            // Elysia skips later onStop callbacks when an earlier callback throws.
            if (!owner.server && this.state === 'idle') this.detach(owner);
          });
          return this.stopping;
        },
      };
    }
    this.detach();
    this.app = app;
    this.server = app.server ?? undefined;
    this.signals.forEach((signal) => {
      const handler = () => {
        if (!app.server) {
          if (this.state === 'idle') this.detach(app);
          return;
        }
        void this.run('signal', signal);
      };
      this.signalHandlers.set(signal, handler);
      process.on(signal, handler);
    });
  }

  detach(app?: Pick<AnyElysia, 'server' | 'stop'>) {
    if (app && app !== this.app) return;
    if (app && this.state === 'idle') this.server = undefined;
    this.signalHandlers.forEach((handler, signal) => process.off(signal, handler));
    this.signalHandlers.clear();
  }

  run(reason: GracefulShutdownReason = 'manual', signal?: Signal): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    if (!this.app?.server || !this.server) {
      return Promise.reject(
        new Error(
          'gracefulShutdown: call app.listen() before runShutdown() and install the plugin on the listening app with .use(), outside group() and guard() callbacks',
        ),
      );
    }

    this.state = 'shutting_down';
    this.reason = reason;
    this.signal = signal;
    this.startedAt = Date.now();
    this.deadlineAt = performance.now() + this.timeout;
    // Publish the shared promise before user hooks can re-enter shutdown.
    this.shutdownPromise = Promise.resolve().then(() => this.execute());
    return this.shutdownPromise;
  }

  toContext(): GracefulShutdownContext {
    if (this.reason === undefined || this.startedAt === undefined) {
      throw new Error('Shutdown context is not available before shutdown begins');
    }
    return {
      state: this.state,
      reason: this.reason,
      signal: this.signal,
      startedAt: this.startedAt,
      activeRequestCount: this.activeRequestCount,
      abortSignal: this.controller.signal,
      outcome: this.outcome,
    };
  }

  private async execute() {
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const deadlineError = new Error(`Shutdown timed out after ${this.timeout}ms`);
    const deadlineExpired = Promise.withResolvers<void>();
    const deadline = setTimeout(
      () => {
        deadlineExpired.resolve();
        this.interrupt(deadlineError, 'timeout');
      },
      Math.max(0, this.deadlineAt - performance.now()),
    );
    let phase: 'stop' | 'shutdown' = 'stop';

    try {
      const connectionsClosed = this.server!.stop(false).catch((error: unknown) => this.interrupt(error, 'stop'));
      phase = 'shutdown';
      if (performance.now() >= this.deadlineAt) this.interrupt(deadlineError, 'timeout');
      this.controller.signal.throwIfAborted();
      const prepared = Promise.resolve(this.options.preShutdown?.(this.toContext())).catch((error: unknown) => {
        this.interrupt(error, 'shutdown');
      });
      await Promise.race([prepared, this.interrupted.promise]);
      if (performance.now() >= this.deadlineAt) this.interrupt(deadlineError, 'timeout');
      this.controller.signal.throwIfAborted();

      const drainDeadlineAt = performance.now() + this.drainTimeout;
      const drainError = new Error(`Request draining timed out after ${this.drainTimeout}ms`);
      if (
        this.drainTimeout === 0 &&
        (this.pendingHandlers > 0 || this.activeRequestCount > 0 || this.server!.pendingWebSockets > 0)
      ) {
        this.interrupt(drainError, 'timeout');
      }
      drainTimer = setTimeout(() => {
        this.interrupt(drainError, 'timeout');
      }, this.drainTimeout);
      await Promise.race([connectionsClosed, this.interrupted.promise]);
      // Clients can disconnect and preShutdown can register work after the listener is idle.
      while (this.pendingHandlers > 0 && !this.controller.signal.aborted) {
        const finished = new Promise<void>((resolve) => {
          this.handlersDrained = resolve;
        });
        await Promise.race([finished, this.interrupted.promise]);
      }
      this.handlersDrained = undefined;
      clearTimeout(drainTimer);
      if (performance.now() >= this.deadlineAt) this.interrupt(deadlineError, 'timeout');
      // An idle Bun server can deliver its stop notification on the next event-loop turn.
      if (this.drainTimeout > 0 && performance.now() > drainDeadlineAt) {
        this.interrupt(drainError, 'timeout');
      }
      this.controller.signal.throwIfAborted();

      const cleaned = Promise.resolve(this.options.onShutdown?.(this.toContext())).catch((error: unknown) => {
        this.interrupt(error, 'shutdown');
      });
      await Promise.race([cleaned, this.interrupted.promise]);
      if (performance.now() >= this.deadlineAt) this.interrupt(deadlineError, 'timeout');
      this.controller.signal.throwIfAborted();
    } catch (error) {
      if (!this.controller.signal.aborted) this.interrupt(error, phase);
    } finally {
      if (drainTimer !== undefined) clearTimeout(drainTimer);
      try {
        // Only this call runs Elysia's onStop lifecycle; escalation uses the raw Bun server.
        const stopping = this.app!.server ? this.app!.stop(this.controller.signal.aborted) : this.stopping;
        const stopped = stopping?.catch((error: unknown) => this.interrupt(error, 'stop'));
        // A forced stop can wait on user code. Leave the remaining budget available for finally.
        if (this.outcome !== 'timed_out') await Promise.race([stopped, deadlineExpired.promise]);
      } catch (error) {
        this.interrupt(error, 'stop');
      }

      if (performance.now() >= this.deadlineAt) this.interrupt(deadlineError, 'timeout');
      try {
        const finalized = Promise.resolve()
          .then(() =>
            this.options.finally?.({ ...this.toContext(), state: 'completed', outcome: this.outcome ?? 'completed' }),
          )
          .catch((error: unknown) => {
            this.outcome ??= 'failed';
            this.controller.abort(error);
            this.report('finally', error);
          });
        await Promise.race([finalized, deadlineExpired.promise]);
      } finally {
        if (performance.now() >= this.deadlineAt) this.interrupt(deadlineError, 'timeout');
        this.outcome ??= 'completed';
        this.state = 'completed';
        clearTimeout(deadline);
        this.detach();
      }
    }
  }

  private interrupt(error: unknown, phase: 'shutdown' | 'stop' | 'timeout') {
    if (this.controller.signal.aborted) {
      if (phase === 'timeout') {
        if (this.outcome !== 'timed_out') {
          this.outcome = 'timed_out';
          this.report(phase, error);
        }
      } else {
        this.report(phase, error);
      }
      return;
    }
    this.outcome = phase === 'timeout' ? 'timed_out' : 'failed';
    this.controller.abort(error);
    this.interrupted.resolve();
    this.report(phase, error);
    try {
      // stop(true) closes sockets but can still wait for uncancellable user work.
      void this.server?.stop(true).catch((stopError: unknown) => this.report('stop', stopError));
    } catch (stopError) {
      this.report('stop', stopError);
    }
  }

  private report(phase: GracefulShutdownErrorContext['phase'], error: unknown) {
    try {
      void Promise.resolve(this.options.onError?.({ phase, error, signal: this.signal })).catch(() => {});
    } catch {
      // A failing logger must not prevent shutdown or create an unhandled rejection.
    }
  }
}
