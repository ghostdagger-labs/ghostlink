import Provider from './GhostlinkProvider.vue';
import ConnectButton from './ConnectButton.vue';
import Modal from './Modal.vue';

export { GhostlinkPlugin, useGhostlink, useDesktopGhostlink } from './context';
/** Component-scoped alternative to GhostlinkPlugin. Borrows a stable client and owns its mounted lifecycle; SSR is passive and unmount does not sign out or destroy the client. */
export const GhostlinkProvider: typeof Provider = Provider;
/** Open wallet login or account details. Supports web and desktop clients; the provider owns initialization. The web default slot receives a readonly snapshot and open action. Use the desktop slot for a desktop client. Theme defaults to dark, label to Connect wallet; variables scopes --ghostlink-* CSS properties. */
export const GhostlinkConnectButton: typeof ConnectButton = ConnectButton;
/** Render one modal host per client. The web content slot or desktop slot can replace the body; custom content owns accessible review controls and client actions. Theme defaults to dark; variables scopes --ghostlink-* CSS properties. */
export const GhostlinkModal: typeof Modal = Modal;
