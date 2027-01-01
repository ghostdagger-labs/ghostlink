<script setup lang="ts">
import { computed, onMounted, ref, useId, watch } from 'vue';
import { Clock, Copy, ExternalLink, LoaderCircle, X } from '@lucide/vue';
import { getDesktopPresentation, trapDialogFocus } from '@ghostdagger/ghostlink-core';
import { useDesktopGhostlink } from './context';

defineProps<{ theme?: 'dark' | 'light'; variables?: Record<string, string> }>();
const { client, snapshot: s } = useDesktopGhostlink();
const titleId = `ghostlink-${useId()}`;
const dialog = ref<HTMLDialogElement>();
const notice = ref('');
const now = ref(Date.now());
const view = computed(() => getDesktopPresentation(s.value, now.value));

function syncDialog() {
  const node = dialog.value;
  if (!node) return;
  if (s.value.open && !node.open) node.showModal();
  if (!s.value.open && node.open) node.close();
}
onMounted(syncDialog);
watch(() => s.value.open, syncDialog, { flush: 'post' });
watch(() => s.value.open && s.value.waiting, (waiting, _, onCleanup) => {
  notice.value = '';
  if (!waiting || typeof window === 'undefined') return;
  now.value = Date.now();
  const interval = setInterval(() => { now.value = Date.now(); }, 1000);
  onCleanup(() => clearInterval(interval));
}, { immediate: true });
function backdrop(event: MouseEvent) {
  const node = dialog.value;
  if (!node || event.target !== node) return;
  const r = node.getBoundingClientRect();
  if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) client.close();
}
async function act(action: () => Promise<unknown>) {
  notice.value = '';
  try { await action(); } catch { /* Session failures appear in the snapshot. */ }
}
async function copy() {
  const waiting = s.value.waiting;
  let message = 'Link copied. Paste it into your browser on this computer.';
  try { await client.copyLink(); } catch { message = 'Could not copy the link. Check your browser or cancel and try again.'; }
  if (s.value.waiting === waiting) notice.value = message;
}
</script>
<template>
  <Teleport to="body">
    <dialog ref="dialog" class="gl-theme gl-dialog" :data-ghostlink-theme="theme ?? 'dark'" :style="variables"
      :aria-labelledby="titleId" @keydown="event => trapDialogFocus(event, dialog!)" @cancel.prevent="client.close" @click="backdrop">
      <header class="gl-header">
        <h2 :id="titleId" class="gl-title" aria-live="polite">{{ view.title }}</h2>
        <button type="button" class="gl-icon-button" aria-label="Close" @click="client.close"><X :size="15" /></button>
      </header>
      <slot name="desktop" :snapshot="s" :client="client">
        <section class="gl-body">
          <p :class="view.mode === 'error' ? 'gl-error' : 'gl-copy'" :role="view.mode === 'error' ? 'alert' : undefined">{{ view.description }}</p>
          <template v-if="view.session">
            <div class="gl-rows">
              <div class="gl-row"><span class="gl-row-label">Account</span><span class="gl-row-value">{{ view.session.address }}</span></div>
              <div class="gl-row"><span class="gl-row-label">Chain</span><span class="gl-row-value">{{ view.session.chainId }}</span></div>
            </div>
            <button type="button" class="gl-button gl-danger gl-full" :disabled="s.busy" @click="act(client.disconnect)">Sign out</button>
          </template>
          <template v-else-if="view.mode === 'login'">
            <template v-if="s.waiting">
              <div class="gl-timer"><Clock :size="14" />{{ view.timer }}</div>
              <button type="button" class="gl-button gl-full" :disabled="view.expired" @click="copy"><Copy :size="16" />Copy sign-in link</button>
            </template>
            <div class="gl-actions"><button type="button" class="gl-button" @click="act(client.cancel)">Cancel</button></div>
            <p v-if="notice" role="status" class="gl-copy">{{ notice }}</p>
          </template>
          <button v-else-if="view.mode === 'ready'" type="button" class="gl-button gl-primary gl-full" :disabled="s.busy" @click="act(client.login)">
            <ExternalLink :size="16" />Continue in browser
          </button>
          <LoaderCircle v-else-if="view.mode === 'restoring'" class="gl-spin" :size="18" />
          <button v-else type="button" class="gl-button gl-primary gl-full" :disabled="s.busy" @click="act(view.retryHost ? client.checkCapabilities : client.restoreSession)">
            {{ view.mode === 'idle' ? 'Check session' : 'Retry' }}
          </button>
        </section>
      </slot>
    </dialog>
  </Teleport>
</template>
