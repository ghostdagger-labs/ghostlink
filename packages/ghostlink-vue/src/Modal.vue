<script setup lang="ts">
import { isDesktopClient, type DesktopController, type DesktopSnapshot, type Ghostlink, type GhostlinkSnapshot } from '@ghostdagger/ghostlink-core';
import WebModal from './GhostlinkModal.vue';
import DesktopModal from './DesktopModal.vue';
import { useProvidedClient } from './context';

defineProps<{
  /** Scoped color theme. Defaults to dark. */
  theme?: 'dark' | 'light';
  /** Scoped --ghostlink-* CSS custom properties. Import @ghostdagger/ghostlink-core/styles.css once. */
  variables?: Record<string, string>;
}>();
defineSlots<{
  content?: (props: { snapshot: GhostlinkSnapshot; client: Ghostlink }) => any;
  desktop?(props: { snapshot: DesktopSnapshot; client: DesktopController }): unknown;
}>();
const desktop = isDesktopClient(useProvidedClient());
</script>
<template>
  <DesktopModal v-if="desktop" v-bind="$props">
    <template v-if="$slots.desktop" #desktop="state"><slot name="desktop" v-bind="state" /></template>
  </DesktopModal>
  <WebModal v-else v-bind="$props">
    <template v-if="$slots.content" #content="state"><slot name="content" v-bind="state" /></template>
  </WebModal>
</template>
