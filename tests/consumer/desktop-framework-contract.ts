// Public framework declarations must work in an app without the private desktop package.
import type { DesktopController, DesktopSnapshot, Ghostlink } from '@ghostdagger/ghostlink-core';
import type { ComponentProps } from 'react';
import {
  GhostlinkProvider as ReactProvider, GhostlinkConnectButton as ReactButton, GhostlinkModal as ReactModal,
  useDesktopGhostlink as useReact,
} from '@ghostdagger/ghostlink-react';
import {
  GhostlinkProvider as VueProvider, GhostlinkConnectButton as VueButton, GhostlinkModal as VueModal,
  useDesktopGhostlink as useVue,
} from '@ghostdagger/ghostlink-vue';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
type State = { client: DesktopController; snapshot: DesktopSnapshot };
type Slot<F> = NonNullable<F> extends (state: infer S) => unknown ? S : never;
export type DesktopFrameworkContract = [
  Assert<Equal<ComponentProps<typeof ReactProvider>['client'], Ghostlink | DesktopController>>,
  Assert<Equal<InstanceType<typeof VueProvider>['$props']['client'], Ghostlink | DesktopController>>,
  Assert<Equal<ReturnType<typeof useReact>, State>>,
  Assert<Equal<ReturnType<typeof useVue>['client'], DesktopController>>,
  Assert<Equal<ReturnType<typeof useVue>['snapshot']['value'], DesktopSnapshot>>,
  Assert<Equal<Slot<ComponentProps<typeof ReactButton>['desktopContent']>, State>>,
  Assert<Equal<Slot<ComponentProps<typeof ReactModal>['desktopContent']>, State>>,
  Assert<Equal<Slot<InstanceType<typeof VueButton>['$slots']['desktop']>, State>>,
  Assert<Equal<Slot<InstanceType<typeof VueModal>['$slots']['desktop']>, State>>,
];

function checkRenderer(client: DesktopController, snapshot: DesktopSnapshot) {
  // @ts-expect-error native clients take merchant order IDs, never raw sends
  client.sendPayment({});
  // @ts-expect-error caller cannot enable a host capability
  snapshot.capabilities.guestPayments = true;
  // @ts-expect-error private link stays in the native host
  snapshot.waiting?.url;
  if (snapshot.guestPayment) {
    // @ts-expect-error receipt state comes from the merchant
    snapshot.guestPayment.status = 'pending';
  }
}
