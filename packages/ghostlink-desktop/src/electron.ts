import { electronTransport } from './bridge.js';
import { controller, type DesktopController, type DesktopOptions } from './controller.js';

/** Reactive Electron renderer client. Only accesses the isolated preload API on first use. */
export function createElectronClient(options?: DesktopOptions): DesktopController {
  return controller('electron', electronTransport, options);
}
