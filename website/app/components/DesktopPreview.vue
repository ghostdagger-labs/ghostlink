<script setup lang="ts">
import { ArrowRight, Monitor, Wallet, ShieldCheck } from '@lucide/vue';

const { ready } = useLandingTheme();
const icons = [Monitor, Wallet, ShieldCheck];
const flows = [
  {
    label: 'Sign in', guide: 'How desktop login works', path: '/docs/desktop-login',
    steps: [
      ['Start in the app', 'The app opens a secure sign-in page in the system browser.'],
      ['Approve in the wallet', 'The user signs a one-time message and approves access for this app.'],
      ['Return to the app', 'Your server verifies the signature. The native host keeps the session credentials out of the UI.'],
    ],
  },
  {
    label: 'Pay with KAS', guide: 'Account payment guide', path: '/docs/desktop-payments',
    steps: [
      ['Choose a purchase', 'Your server checks the signed-in account and sets the recipient and amount for the order.'],
      ['Review the payment', 'The user checks the details in the browser and approves this send in the wallet.'],
      ['Verify before delivery', 'Your server checks the payment on chain and grants access only after the required confirmations.'],
    ],
  },
  {
    label: 'Guest checkout', guide: 'Guest checkout guide', path: '/docs/desktop-guest',
    steps: [
      ['Skip sign-in', 'Your server issues a credential for one order. The native host keeps it private.'],
      ['Approve one payment', 'The guest reviews the order in the browser and authorizes the KAS transfer in the wallet.'],
      ['Unlock the purchase', 'Your server verifies the payment on chain and checks the guest’s access to this order.'],
    ],
  },
] as const;
const selected = ref<(typeof flows)[number]>(flows[0]);
</script>

<template>
  <section id="desktop" aria-labelledby="desktop-heading">
    <div class="section-inner desktop-layout">
      <div>
        <span class="eyebrow">Desktop SDK · Source preview</span>
        <h2 id="desktop-heading">Bring browser wallets to Tauri and Electron.</h2>
        <p class="section-intro">Let users sign in or check out as guests with their browser wallet. Signing in never authorizes spending. Each KAS payment needs its own approval. Your server can <NuxtLink to="/docs/desktop-verification">verify the payment on chain</NuxtLink> before delivery.</p>
        <p class="requirements">The npm beta includes browser and server support. Build the native preview from source and connect your own HTTPS backend.</p>
        <div class="desktop-links">
          <NuxtLink class="text-link desktop-start" to="/docs/desktop">Desktop setup <ArrowRight :size="16" aria-hidden="true" /></NuxtLink>
          <NuxtLink class="text-link" to="/docs/agents">Guide for AI coding agents <ArrowRight :size="14" aria-hidden="true" /></NuxtLink>
        </div>
      </div>
      <div class="flow">
        <div class="flow-options" role="group" aria-label="Explore desktop flows">
          <button v-for="flow in flows" :key="flow.path" type="button" :disabled="!ready"
            :aria-pressed="flow.path === selected.path" @click="selected = flow">{{ flow.label }}</button>
        </div>
        <div aria-live="polite" aria-atomic="true">
          <ol>
            <li v-for="([title, description], index) in selected.steps" :key="title">
              <span class="step-icon"><component :is="icons[index]" :size="19" aria-hidden="true" /></span>
              <div><h3>{{ title }}</h3><p>{{ description }}</p></div>
            </li>
          </ol>
          <NuxtLink class="text-link" :to="selected.path">{{ selected.guide }} <ArrowRight :size="14" aria-hidden="true" /></NuxtLink>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
#desktop { border-bottom: 1px solid var(--line); }
.desktop-layout { display: grid; grid-template-columns: 1fr 1.1fr; align-items: center; gap: clamp(32px, 6vw, 84px); }
#desktop .section-intro { max-width: 49ch; margin-bottom: 16px; font-size: 17px; }
.section-intro a { text-decoration: underline; text-underline-offset: 3px; }
.requirements, .flow p { margin: 0; font-size: 14px; line-height: 1.55; color: var(--ink2); text-wrap: pretty; }
.requirements { max-width: 55ch; }
.desktop-links { display: flex; flex-wrap: wrap; align-items: center; gap: 18px; margin-top: 26px; }
.desktop-links .desktop-start { background: var(--acc); color: var(--accInk); padding: 14px 18px; border-radius: 12px; }
.desktop-start:hover { filter: brightness(1.08); }
.flow { --pad: 26px; min-width: 0; background: var(--surf); border: 1px solid var(--line); border-radius: 18px; box-shadow: var(--shadow); }
.flow-options { display: flex; gap: 4px; padding: 8px; background: var(--surf2); border-radius: 18px 18px 0 0; border-bottom: 1px solid var(--line); }
.flow-options button { flex: auto; min-height: 38px; padding: 6px; color: var(--ink2); font-size: 14px; font-weight: 650; border-radius: 10px; }
.flow-options button:hover { color: var(--ink); background: var(--chip); }
.flow-options button[aria-pressed="true"] { background: var(--chipOn); color: var(--chipOnInk); }
.flow ol { list-style: none; padding: 0; margin: var(--pad); }
.flow li { display: flex; position: relative; align-items: flex-start; gap: 16px; }
.flow li:not(:last-child) { padding-bottom: 22px; }
.flow li:not(:last-child)::before { content: ''; position: absolute; top: 44px; bottom: 6px; left: 19px; border-left: 1px dashed var(--line2); }
.step-icon { display: grid; place-items: center; flex: none; width: 38px; height: 38px; border-radius: 11px; background: var(--accSoft); color: var(--acc); }
.flow li:last-child .step-icon { background: var(--okSoft); color: var(--okText); }
.flow h3 { margin: 0 0 4px; font: 600 15px/1.35 Sora, sans-serif; letter-spacing: -.3px; }
.flow .text-link { margin: 0 var(--pad) var(--pad); }
@media (max-width: 880px) {
  .desktop-layout { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 520px) {
  .flow { --pad: 18px; }
  .flow li { gap: 12px; }
  .flow-options button { padding: 4px; font-size: 13px; }
}
</style>
