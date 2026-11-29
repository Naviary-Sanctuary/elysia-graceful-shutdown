import type { AnyElysia } from 'elysia';

/** OS signal name. The plugin rejects unavailable and uncatchable signals at runtime. */
export type Signal = NodeJS.Signals;

/** `completed` means the plugin flow ended; inspect `outcome` for success. */
export type GracefulShutdownState = 'idle' | 'shutting_down' | 'completed';

export type GracefulShutdownReason = 'signal' | 'manual';

export type GracefulShutdownOutcome = 'completed' | 'timed_out' | 'failed';

export interface GracefulShutdownStatus {
  readonly state: GracefulShutdownState;
  readonly reason?: GracefulShutdownReason;
  readonly signal?: Signal;
  /** Unix timestamp in milliseconds. */
  readonly startedAt?: number;
  /** Bun's pending HTTP request count, including streaming responses. */
  readonly activeRequestCount: number;
  /** The result so far. A failure or timeout in finally can still change it. */
  readonly outcome?: GracefulShutdownOutcome;
}

export interface GracefulShutdownContext extends GracefulShutdownStatus {
  readonly reason: GracefulShutdownReason;
  readonly startedAt: number;
  /** Aborted on deadline or failure. Hooks should stop their own work cooperatively. */
  readonly abortSignal: AbortSignal;
}

export type GracefulShutdownErrorContext = {
  readonly phase: 'shutdown' | 'stop' | 'timeout' | 'finally';
  readonly error: unknown;
  readonly signal?: Signal;
};

export type GracefulShutdownOptions = {
  /** @default ['SIGTERM', 'SIGINT'] */
  signals?: readonly Signal[];
  /**
   * Milliseconds to wait for Bun connections and running Elysia handlers after preShutdown.
   * Expiry cancels shutdown, force-closes connections, and skips onShutdown.
   * Defaults to the effective timeout; must be between 0 and timeout.
   */
  drainTimeout?: number;
  /**
   * Deadline in milliseconds for signal and manual shutdown, including finally.
   * Does not preempt JavaScript work or force the process to exit.
   * @default 30000
   */
  timeout?: number;
  /** Errors thrown or rejected by this reporter are safely ignored. */
  onError?: (context: GracefulShutdownErrorContext) => void | Promise<void>;
  /** Stop schedulers and close long-lived streams/WebSockets after new connections are blocked. */
  preShutdown?: (context: GracefulShutdownContext) => void | Promise<void>;
  /** Runs after native drain and Elysia handler completion. Drain application jobs before closing databases here. */
  onShutdown?: (context: GracefulShutdownContext) => void | Promise<void>;
  /** Runs once. Async work is only awaited while the overall deadline remains. */
  finally?: (context: GracefulShutdownContext) => void | Promise<void>;
};

/** The effective configuration, including defaults applied when the plugin was created. */
export interface GracefulShutdownResolvedOptions extends Readonly<GracefulShutdownOptions> {
  readonly signals: readonly Signal[];
  readonly timeout: number;
  readonly drainTimeout: number;
}

export interface GracefulShutdownStore extends GracefulShutdownStatus {
  /** Track a Promise until it settles. Returns the original input, including synchronous values. */
  readonly trackHandler: <T>(result: T) => T;
  /** Snapshot the current phase. Throws before shutdown begins. */
  readonly toContext: () => GracefulShutdownContext;
}

/** The shutdown API exposed on the Elysia app and its request contexts. */
export interface GracefulShutdownController {
  readonly options: GracefulShutdownResolvedOptions;
  readonly store: GracefulShutdownStore;
  /** Pass as the listen callback to verify that this server ran the plugin's start hook. */
  readonly assertAttached: (server: NonNullable<AnyElysia['server']>) => void;
  readonly runShutdown: (reason?: GracefulShutdownReason, signal?: Signal) => Promise<void>;
}
