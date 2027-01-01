export {
  createGhostlinkDesktop, createElectronDesktopClient, createTauriDesktopClient,
  type DesktopClient, type DesktopTransport, type DesktopWaiting, type DesktopPaymentStart,
  type DesktopGuestPayment, type DesktopPayment, type DesktopPaymentVerification,
} from './bridge.js';
export {
  DESKTOP_PROTOCOL_VERSION, createDesktopClient, type DesktopController, type DesktopOptions,
  type DesktopSnapshot, type DesktopCapabilities, type VersionedDesktopTransport,
} from './controller.js';
export { DesktopError, type DesktopErrorCode } from './errors.js';
export { createTauriClient, type TauriClientOptions, type TauriBridgeOptions, type TauriCore } from './tauri.js';
export { createElectronClient } from './electron.js';
