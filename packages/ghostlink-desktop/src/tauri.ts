import { tauriTransport } from './bridge.js';
import { controller, type DesktopController, type DesktopOptions } from './controller.js';

/** Reactive Tauri v2 client. Checks the app's fixed commands on first use, never during SSR. */
export function createTauriClient(options?: DesktopOptions): DesktopController {
  return controller('tauri', tauriTransport, options);
}
