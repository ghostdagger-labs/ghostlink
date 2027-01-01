import { tauriTransport, type TauriBridgeOptions } from './bridge.js';
import { controller, type DesktopController, type DesktopOptions } from './controller.js';

export type { TauriCore, TauriBridgeOptions } from './bridge.js';
export interface TauriClientOptions extends DesktopOptions, TauriBridgeOptions {}

/** Reactive Tauri v2 client. Use { plugin: true } with tauri-plugin-ghostlink. No host calls during SSR. */
export function createTauriClient({ plugin, core, ...options }: TauriClientOptions = {}): DesktopController {
  return controller('tauri', () => tauriTransport({ plugin, core }), options);
}
