/** Catchable OS signal used to initiate shutdown. */
export type Signal = NodeJS.Signals;

/** `completed` means the plugin flow ended; inspect `outcome` for success. */
export type GracefulShutdownState = 'idle' | 'shutting_down' | 'completed';

export type GracefulShutdownReason = 'signal' | 'manual';

export type GracefulShutdownOutcome = 'completed' | 'timed_out' | 'failed';

export type GracefulShutdownContext = {
  signal?: Signal;
  state: GracefulShutdownState;
  reason: GracefulShutdownReason;
  /** Unix timestamp in milliseconds. */
  startedAt: number;
  /** Bun's pending HTTP request count, including streaming responses. */
  activeRequestCount: number;
  /** Aborted on deadline or failure. Hooks should stop their own work cooperatively. */
  abortSignal: AbortSignal;
  /** The result so far. A failure or timeout in finally can still change it. */
  outcome?: GracefulShutdownOutcome;
};

export type GracefulShutdownErrorContext = {
  phase: 'shutdown' | 'stop' | 'timeout' | 'finally';
  error: unknown;
  signal?: Signal;
};

export type GracefulShutdownOptions = {
  /** @default ['SIGTERM', 'SIGINT'] */
  signals?: Signal[];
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
