<script setup lang="ts">
import { computed } from 'vue';
import { Link2 } from '@lucide/vue';
import { getDesktopPresentation, isDesktopClient, type DesktopController, type DesktopSnapshot, type GhostlinkSnapshot } from '@ghostdagger/ghostlink-core';
import WebButton from './GhostlinkConnectButton.vue';
import { useDesktopGhostlink, useProvidedClient } from './context';

defineProps<{
  /** Scoped color theme. Defaults to dark. */
  theme?: 'dark' | 'light';
  /** Scoped --ghostlink-* CSS custom properties. Import @ghostdagger/ghostlink-core/styles.css once. */
  variables?: Record<string, string>;
  /** Signed-out button/accessibility label. Defaults to Connect wallet. */
  label?: string;
}>();
defineSlots<{
  default?: (props: { snapshot: GhostlinkSnapshot; open: () => void }) => any;
  desktop?(props: { snapshot: DesktopSnapshot; client: DesktopController }): unknown;
}>();
const desktop = isDesktopClient(useProvidedClient()) ? useDesktopGhostlink() : null;
const view = computed(() => desktop && getDesktopPresentation(desktop.snapshot.value, Date.now()));
</script>
<template>
  <button v-if="desktop && view" type="button" class="gl-theme gl-connect" :data-ghostlink-theme="theme ?? 'dark'"
    :style="variables" :data-authenticated="!!view.session" :disabled="view.disabled" aria-haspopup="dialog"
    :aria-label="view.session ? 'Account ' + view.session.address : (label ?? 'Connect wallet')" @click="desktop.client.open">
    <slot name="desktop" :client="desktop.client" :snapshot="desktop.snapshot.value">
      <template v-if="view.session"><span class="gl-wallet-mark" aria-hidden="true">K</span>{{ view.address }}</template>
      <template v-else><Link2 :size="16" aria-hidden="true" />{{ label ?? 'Connect wallet' }}</template>
    </slot>
  </button>
  <WebButton v-else v-bind="$props">
    <template v-if="$slots.default" #default="state"><slot v-bind="state" /></template>
  </WebButton>
</template>
