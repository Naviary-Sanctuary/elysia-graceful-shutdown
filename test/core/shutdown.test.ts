import { describe, expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { Elysia, type AnyElysia } from 'elysia';
import { GracefulShutdownLifecycle } from '../../src/core/index.js';

describe('GracefulShutdownLifecycle', () => {
  test('preserves synchronous results and observes a rejected promise without creating another rejection', async () => {
    const lifecycle = new GracefulShutdownLifecycle({ signals: [] });
    const response = new Response('ok');
    expect(lifecycle.trackHandler(response)).toBe(response);
    expect(lifecycle.trackHandler(null)).toBeNull();
    const producer = Promise.withResolvers<void>();
    const failure = new Error('producer failed');
    expect(lifecycle.trackHandler(producer.promise)).toBe(producer.promise);
    const handled = producer.promise.catch((error: unknown) => error);
    producer.reject(failure);
    expect(await handled).toBe(failure);
    // Give Bun a turn to detect an unhandled rejection from the tracking observer.
    await Bun.sleep(0);
  });

  test('drains a promise created in another JavaScript realm', async () => {
    const producer = runInNewContext('Promise.withResolvers()') as PromiseWithResolvers<void>;
    const events: string[] = [];
    const lifecycle = new GracefulShutdownLifecycle({
      signals: [],
      onShutdown: () => {
        events.push('cleanup');
      },
    });
    lifecycle.attach({
      server: { pendingRequests: 0, stop: async () => undefined } as NonNullable<AnyElysia['server']>,
      stop: async () => new Elysia(),
    });
    expect(producer.promise).not.toBeInstanceOf(Promise);
    expect(lifecycle.trackHandler(producer.promise)).toBe(producer.promise);
    const running = lifecycle.run();
    try {
      await Bun.sleep(0);
      expect(events).toEqual([]);
    } finally {
      producer.resolve();
      await running;
    }
    expect(events).toEqual(['cleanup']);
  });

  test('shares one promise, waits for native drain, and preserves lifecycle order', async () => {
    const events: string[] = [];
    const drain = Promise.withResolvers<void>();
    const pre = Promise.withResolvers<void>();
    let reentrant: Promise<void> | undefined;
    const lifecycle = new GracefulShutdownLifecycle({
      signals: [],
      timeout: 1_000,
      preShutdown: async () => {
        events.push('pre');
        reentrant = lifecycle.run('signal', 'SIGINT');
        await pre.promise;
      },
      onShutdown: ({ activeRequestCount }) => {
        events.push(`cleanup:${activeRequestCount}`);
      },
      finally: ({ outcome, reason, state }) => {
        events.push(`finally:${outcome}:${reason}:${state}`);
      },
    });
    const server = {
      pendingRequests: 1,
      stop: (force?: boolean): Promise<void> => {
        events.push(`native:${force}`);
        return drain.promise;
      },
    } as NonNullable<AnyElysia['server']>;
    lifecycle.attach({
      server,
      stop: async () => {
        events.push('app.stop');
        return new Elysia();
      },
    });
    const first = lifecycle.run('manual');
    const second = lifecycle.run('signal', 'SIGTERM');
    expect(first).toBe(second);
    await Bun.sleep(1);
    expect(reentrant).toBe(first);
    expect(events).toEqual(['native:false', 'pre']);
    pre.resolve();
    await Bun.sleep(1);
    expect(events).toEqual(['native:false', 'pre']);
    Object.assign(server, { pendingRequests: 0 });
    drain.resolve();
    await first;
    expect(events).toEqual(['native:false', 'pre', 'cleanup:0', 'app.stop', 'finally:completed:manual:completed']);
    expect(lifecycle.run()).toBe(first);
  });

  test('drains work registered during preShutdown after the listener is already idle', async () => {
    const nativeStopped = Promise.withResolvers<void>();
    const registered = Promise.withResolvers<void>();
    const work = Promise.withResolvers<void>();
    const events: string[] = [];
    const lifecycle = new GracefulShutdownLifecycle({
      signals: [],
      timeout: 1_000,
      preShutdown: async () => {
        await nativeStopped.promise;
        await Bun.sleep(0);
        lifecycle.trackHandler(work.promise);
        events.push('registered');
        registered.resolve();
      },
      onShutdown: () => {
        events.push('resources closed');
      },
    });
    lifecycle.attach({
      server: { pendingRequests: 0, stop: async () => nativeStopped.resolve() } as NonNullable<AnyElysia['server']>,
      stop: async () => new Elysia(),
    });

    const running = lifecycle.run();
    try {
      await registered.promise;
      await Bun.sleep(0);
      expect(events).toEqual(['registered']);
    } finally {
      work.resolve();
      await running;
    }
    expect(events).toEqual(['registered', 'resources closed']);
    expect(lifecycle.outcome).toBe('completed');
  });

  test('times out a suspended preShutdown without starting cleanup later', async () => {
    const pre = Promise.withResolvers<void>();
    const events: string[] = [];
    const lifecycle = new GracefulShutdownLifecycle({
      signals: [],
      timeout: 20,
      preShutdown: () => pre.promise,
      onShutdown: () => {
        events.push('cleanup');
      },
      onError: ({ phase }) => {
        events.push(`error:${phase}`);
      },
      finally: ({ abortSignal, outcome }) => {
        events.push(`finally:${outcome}:${abortSignal.aborted}`);
      },
    });
    lifecycle.attach({
      server: { pendingRequests: 0, stop: async () => undefined } as NonNullable<AnyElysia['server']>,
      stop: async () => new Elysia(),
    });
    await lifecycle.run('manual');
    expect(events).toEqual(['error:timeout', 'finally:timed_out:true']);
    pre.resolve();
    await Bun.sleep(5);
    expect(events).toEqual(['error:timeout', 'finally:timed_out:true']);
  });

  test('bounds drain even when force-stop never resolves', async () => {
    const events: string[] = [];
    const never = new Promise<never>(() => {});
    const lifecycle = new GracefulShutdownLifecycle({
      signals: [],
      timeout: 200,
      drainTimeout: 10,
      onShutdown: () => {
        events.push('cleanup');
      },
      finally: ({ outcome }) => {
        events.push(`finally:${outcome}`);
      },
      onError: ({ phase }) => {
        events.push(phase);
      },
    });
    lifecycle.attach({
      server: {
        pendingRequests: 1,
        stop: (force?: boolean): Promise<void> => {
          events.push(`native:${force}`);
          return never;
        },
      } as NonNullable<AnyElysia['server']>,
      stop: () => {
        events.push('app.stop');
        return never;
      },
    });
    await lifecycle.run('manual');
    expect(events).toEqual(['native:false', 'timeout', 'native:true', 'app.stop', 'finally:timed_out']);
  });

  test('awaits finally within the overall deadline when the forced server stop is still pending', async () => {
    const events: string[] = [];
    const lifecycle = new GracefulShutdownLifecycle({
      signals: [],
      timeout: 1_000,
      drainTimeout: 5,
      finally: async ({ outcome }) => {
        events.push(`finally:${outcome}`);
        await Bun.sleep(5);
        events.push('finally:end');
      },
    });
    lifecycle.attach({
      server: { pendingRequests: 1, stop: () => new Promise<void>(() => {}) } as NonNullable<AnyElysia['server']>,
      stop: () => new Promise<never>(() => {}),
    });
    await lifecycle.run();
    expect(events).toEqual(['finally:timed_out', 'finally:end']);
  });

  test('bounds finally and reports a late rejection without an unhandled promise', async () => {
    const final = Promise.withResolvers<void>();
    const errors: string[] = [];
    const lifecycle = new GracefulShutdownLifecycle({
      signals: [],
      timeout: 15,
      finally: () => final.promise,
      onError: ({ phase }) => {
        errors.push(phase);
      },
    });
    lifecycle.attach({
      server: { pendingRequests: 0, stop: async () => undefined } as NonNullable<AnyElysia['server']>,
      stop: async () => new Elysia(),
    });
    await lifecycle.run('manual');
    expect(lifecycle.outcome).toBe('timed_out');
    final.reject(new Error('late final failure'));
    await Bun.sleep(1);
    expect(errors).toEqual(['timeout', 'finally']);
  });

  test.each(['preShutdown', 'onShutdown', 'finally'] as const)(
    'reports %s rejection even with a failing logger',
    async (hook) => {
      const phases: string[] = [];
      let stops = 0;
      let finalCalls = 0;
      const lifecycle = new GracefulShutdownLifecycle({
        signals: [],
        timeout: 100,
        finally: () => {
          finalCalls += 1;
        },
        [hook]: async () => {
          if (hook === 'finally') finalCalls += 1;
          throw new Error(`${hook} failed`);
        },
        onError: async ({ phase }) => {
          phases.push(phase);
          throw new Error('logger failed');
        },
      });
      lifecycle.attach({
        server: { pendingRequests: 0, stop: async () => undefined } as NonNullable<AnyElysia['server']>,
        stop: async () => {
          stops += 1;
          return new Elysia();
        },
      });
      await lifecycle.run('manual');
      expect(phases).toEqual([hook === 'finally' ? 'finally' : 'shutdown']);
      expect(finalCalls).toBe(1);
      expect(stops).toBe(1);
      expect(lifecycle.outcome).toBe('failed');
      expect(lifecycle.toContext().abortSignal.reason).toEqual(new Error(`${hook} failed`));
    },
  );

  test('handles a native stop rejection while preShutdown is still pending', async () => {
    const phases: string[] = [];
    const lifecycle = new GracefulShutdownLifecycle({
      signals: [],
      timeout: 100,
      preShutdown: () => new Promise<void>(() => {}),
      onError: ({ phase }) => {
        phases.push(phase);
      },
    });
    lifecycle.attach({
      server: {
        pendingRequests: 0,
        stop: (force?: boolean): Promise<void> =>
          force ? Promise.resolve() : Promise.reject(new Error('native stop failed')),
      } as NonNullable<AnyElysia['server']>,
      stop: async () => new Elysia(),
    });
    await lifecycle.run('manual');
    expect(phases).toEqual(['stop']);
    expect(lifecycle.outcome).toBe('failed');
  });

  test('reports a failing Elysia stop and still finalizes once', async () => {
    const events: string[] = [];
    const lifecycle = new GracefulShutdownLifecycle({
      signals: [],
      onError: ({ phase }) => {
        events.push(phase);
      },
      finally: () => {
        events.push('finally');
      },
    });
    lifecycle.attach({
      server: { pendingRequests: 0, stop: async () => undefined } as NonNullable<AnyElysia['server']>,
      stop: async () => {
        throw new Error('stop failed');
      },
    });
    await lifecycle.run('manual');
    expect(events).toEqual(['stop', 'finally']);
    expect(lifecycle.outcome).toBe('failed');
  });

  test('checks the deadline after synchronous hooks block the event loop', async () => {
    const events: string[] = [];
    const lifecycle = new GracefulShutdownLifecycle({
      signals: [],
      timeout: 5,
      preShutdown: () => {
        const until = performance.now() + 15;
        while (performance.now() < until) {
          // Simulate synchronous user work that prevents the timeout callback from running.
        }
      },
      onShutdown: () => {
        events.push('cleanup');
      },
      finally: ({ outcome }) => {
        events.push(`finally:${outcome}`);
      },
    });
    lifecycle.attach({
      server: { pendingRequests: 0, stop: async () => undefined } as NonNullable<AnyElysia['server']>,
      stop: async () => new Elysia(),
    });
    await lifecycle.run();
    expect(events).toEqual(['finally:timed_out']);
  });

  test.each(['preShutdown', 'onShutdown'] as const)('reports a late %s rejection after the deadline', async (hook) => {
    const suspended = Promise.withResolvers<void>();
    const phases: string[] = [];
    const lifecycle = new GracefulShutdownLifecycle({
      signals: [],
      timeout: 10,
      [hook]: () => suspended.promise,
      onError: ({ phase }) => {
        phases.push(phase);
      },
    });
    lifecycle.attach({
      server: { pendingRequests: 0, stop: async () => undefined } as NonNullable<AnyElysia['server']>,
      stop: async () => new Elysia(),
    });
    await lifecycle.run();
    expect(phases).toEqual(['timeout']);
    suspended.reject(new Error('late hook failure'));
    await Bun.sleep(1);
    expect(phases).toEqual(['timeout', 'shutdown']);
    expect(lifecycle.outcome).toBe('timed_out');
  });

  test('waits for async finally after an ordinary failure within the remaining deadline', async () => {
    const finalized = Promise.withResolvers<void>();
    const finalStarted = Promise.withResolvers<void>();
    const lifecycle = new GracefulShutdownLifecycle({
      signals: [],
      timeout: 100,
      preShutdown: () => {
        throw new Error('pre failed');
      },
      finally: () => {
        finalStarted.resolve();
        return finalized.promise;
      },
    });
    lifecycle.attach({
      server: { pendingRequests: 0, stop: async () => undefined } as NonNullable<AnyElysia['server']>,
      stop: async () => new Elysia(),
    });
    let finished = false;
    const running = lifecycle.run().then(() => {
      finished = true;
    });
    await finalStarted.promise;
    await Bun.sleep(1);
    expect(finished).toBe(false);
    expect(lifecycle.state).toBe('shutting_down');
    finalized.resolve();
    await running;
    expect(finished).toBe(true);
    expect(lifecycle.state).toBe('completed');
    expect(lifecycle.outcome).toBe('failed');
  });

  test('still enforces the finalization deadline after a previous failure', async () => {
    const phases: string[] = [];
    const lifecycle = new GracefulShutdownLifecycle({
      signals: [],
      timeout: 10,
      preShutdown: () => {
        throw new Error('pre failed');
      },
      finally: () => new Promise<void>(() => {}),
      onError: ({ phase }) => {
        phases.push(phase);
      },
    });
    lifecycle.attach({
      server: { pendingRequests: 0, stop: async () => undefined } as NonNullable<AnyElysia['server']>,
      stop: async () => new Elysia(),
    });
    await lifecycle.run();
    expect(phases).toEqual(['shutdown', 'timeout']);
    expect(lifecycle.outcome).toBe('timed_out');
  });
});
