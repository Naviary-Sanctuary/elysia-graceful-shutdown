import { controller } from './consumer.js';
import type {
  GracefulShutdownController,
  GracefulShutdownResolvedOptions,
  GracefulShutdownStatus,
  GracefulShutdownStore,
} from 'elysia-graceful-shutdown';

export const api: GracefulShutdownController = controller;
export const options: GracefulShutdownResolvedOptions = api.options;
export const store: GracefulShutdownStore = api.store;
export const status: GracefulShutdownStatus = store;
export const timeout: number = options.timeout;
export const tracked: Promise<number> = store.trackHandler(Promise.resolve(1));

// @ts-expect-error The effective timeout is fixed when the plugin is created.
controller.options.timeout = 1;
// @ts-expect-error The resolved signal list is immutable.
controller.options.signals.push('SIGINT');
// @ts-expect-error Only the lifecycle may change the shutdown state.
controller.store.state = 'idle';
// @ts-expect-error Server attachment belongs to the plugin.
void controller.store.attach;
