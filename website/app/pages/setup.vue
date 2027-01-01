<script setup lang="ts">
import { ArrowRight, Check, Copy, Globe, Monitor, Atom, Terminal } from '@lucide/vue';
import { frameworks, platforms, setupLabel, setupPlan, type Platform, type Setup } from '../data/setup';
import { desktopRevision, releaseVersion } from '../data/release';

useSeoMeta({
  title: 'Guided setup — Ghostlink',
  description: 'Choose your platform, framework and wallet features to get Ghostlink installation commands and client and server examples.',
});
const { theme, ready } = useLandingTheme();
const icons = { web: Globe, tauri: Monitor, electron: Atom, rust: Terminal };
const requested = useRoute().query.platform;
const platform: Platform = typeof requested === 'string' && Object.hasOwn(platforms, requested) ? requested as Platform : 'web';
const setup = reactive<Setup>({ platform, framework: 'Vue', login: true, account: false, guest: false, verification: false });
const web = computed(() => setup.platform === 'web');
const hasOrder = computed(() => !web.value && (setup.account || setup.guest));
const features = computed(() => [
  { id: 'login', label: 'Wallet sign-in', disabled: web.value || setup.account || !setup.guest },
  { id: 'account', label: 'Account payments', disabled: false },
  { id: 'guest', label: 'Guest checkout', disabled: web.value },
  { id: 'verification', label: 'Blockchain verification', disabled: !hasOrder.value },
] as const);

// An account order always requires login. A guest-only client can leave the OS store closed.
watch(() => setup.platform, () => {
  if (web.value) setup.guest = false;
  if (!web.value && setup.framework === 'Nuxt') setup.framework = 'Vue';
});
watch(() => [setup.account, setup.guest], () => {
  if (setup.account || !setup.guest) setup.login = true;
});
watch(hasOrder, enabled => { setup.verification = enabled; });

const tabs = { install: 'Install', client: 'Client', backend: 'Backend' };
type Tab = keyof typeof tabs;
const current = ref<Tab>('install');
const plan = computed(() => setupPlan(setup));
const section = computed(() => plan.value[current.value]);
const label = computed(() => setupLabel(setup));
const selectedFeatures = computed(() => features.value.filter(feature => setup[feature.id]).map(feature => feature.label).join(' · '));
const feedback = ref('');
const copied = ref<'code' | 'guide'>();
let timeout: ReturnType<typeof setTimeout> | undefined;
function clearFeedback() {
  clearTimeout(timeout);
  copied.value = undefined;
  feedback.value = '';
}
watch(section, clearFeedback);
onBeforeUnmount(clearFeedback);
async function copy(kind: 'code' | 'guide') {
  clearFeedback();
  const active = section.value;
  const text = kind === 'code' ? active.code : [
    'Ghostlink · ' + label.value,
    selectedFeatures.value,
    ...Object.values(plan.value).map(({ file, code, steps, links }) =>
      [file, code, ...steps, ...links.map(link => link.label + ' ' + new URL(link.href, location.origin).href)].join('\n')),
  ].join('\n\n');
  try {
    await navigator.clipboard.writeText(text);
    if (section.value !== active) return;
    copied.value = kind;
    feedback.value = kind === 'code' ? 'Code copied.' : 'All three steps copied.';
    timeout = setTimeout(clearFeedback, 2200);
  } catch {
    feedback.value = 'Clipboard unavailable. Select the code and copy it manually.';
  }
}
</script>

<template>
  <div class="landing setup" :data-theme="theme">
    <a href="#setup" class="skip-link">Skip to content</a>
    <LandingHeader />
    <main id="setup" tabindex="-1" class="section-inner">
      <span class="eyebrow">Guided setup</span>
      <h1>Set up Ghostlink</h1>
      <p class="lead">Choose how your app runs. Get matching commands, starter code and backend requirements.</p>

      <div class="workspace">
        <div class="choices">
          <fieldset :disabled="!ready">
            <legend>Platform</legend>
            <div class="platform-grid">
              <label v-for="(name, id) in platforms" :key="id">
                <input v-model="setup.platform" type="radio" name="platform" :value="id" />
                <component :is="icons[id]" :size="17" aria-hidden="true" />
                {{ name }}
              </label>
            </div>
          </fieldset>
          <fieldset v-if="setup.platform !== 'rust'" :disabled="!ready">
            <legend>Framework</legend>
            <div class="frameworks">
              <label v-for="name in frameworks.filter(name => web || name !== 'Nuxt')" :key="name">
                <input v-model="setup.framework" type="radio" name="framework" :value="name" />
                {{ name }}
              </label>
            </div>
          </fieldset>
          <fieldset class="features" :disabled="!ready" aria-describedby="feature-note">
            <legend>Features</legend>
            <label v-for="feature in features" :key="feature.id">
              <input v-model="setup[feature.id]" type="checkbox" :disabled="feature.disabled" />
              <span>{{ feature.label }}</span>
              <small v-if="feature.id === 'login' && feature.disabled">Required</small>
              <small v-if="feature.id === 'verification' && hasOrder">Recommended</small>
            </label>
            <p id="feature-note" v-if="web">Hosted guest checkout and the verification worker are available for desktop orders. Web apps handle settlement on their own backend.</p>
            <p id="feature-note" v-else-if="setup.account">Account payments require sign-in. Every send still needs separate wallet approval.</p>
            <p id="feature-note" v-else-if="setup.guest">Turn off sign-in for guest-only checkout. Keep guest credentials in the native host.</p>
            <p id="feature-note" v-else>Select a payment option to configure verification. Guest checkout can run without sign-in.</p>
          </fieldset>
          <a class="text-link jump" href="#guide">View setup steps <ArrowRight :size="15" aria-hidden="true" /></a>
        </div>

        <section id="guide" aria-labelledby="guide-title" tabindex="-1" class="guide">
          <div class="summary">
            <div>
              <span class="channel" :class="{ published: web }">
                {{ web ? 'npm · ' + releaseVersion : 'Source preview · ' + desktopRevision.slice(0, 7) }}
              </span>
              <h2 id="guide-title">{{ platforms[setup.platform] }}<template v-if="setup.platform !== 'rust'"> · {{ setup.framework }}</template></h2>
            </div>
            <button type="button" class="copy-guide" :disabled="!ready" @click="copy('guide')">
              <component :is="copied === 'guide' ? Check : Copy" :size="15" aria-hidden="true" />Copy guide
            </button>
            <span class="selection" aria-live="polite">{{ selectedFeatures }}</span>
          </div>
          <div class="tabs" role="group" aria-label="Setup steps">
            <button v-for="(name, key) in tabs" :key="key" type="button" :disabled="!ready"
              :aria-pressed="current === key" @click="current = key">{{ name }}</button>
          </div>
          <div class="detail">
            <div class="code">
              <div class="code-bar">
                <span>{{ section.file }}</span>
                <button :disabled="!ready" type="button" @click="copy('code')">
                  <component :is="copied === 'code' ? Check : Copy" :size="14" aria-hidden="true" />Copy code
                </button>
              </div>
              <pre tabindex="0" :aria-label="tabs[current] + ' code'"><code>{{ section.code }}</code></pre>
            </div>
            <p role="status" :class="{ message: feedback }">{{ feedback }}</p>
            <p v-if="hasOrder && !setup.verification" class="caution">Approval only. These orders cannot unlock purchases through Ghostlink.</p>
            <ul>
              <li v-for="step in section.steps" :key="step">{{ step }}</li>
            </ul>
            <div class="links">
              <a v-for="link in section.links" :key="link.href" :href="link.href" class="text-link">
                {{ link.label }} <ArrowRight :size="14" aria-hidden="true" />
              </a>
            </div>
          </div>
        </section>
      </div>
    </main>
    <LandingFooter />
  </div>
</template>

<style scoped>
.setup { min-height: 100vh; }
.setup main { padding-block: clamp(36px, 5vw, 64px) 72px; }
.setup h1 { margin: 12px 0; font: 600 clamp(40px, 4vw, 52px)/1.1 Sora, sans-serif; letter-spacing: -2px; }
.lead { margin: 0 0 36px; color: var(--ink2); font-size: 17px; line-height: 1.5; text-wrap: pretty; }
.workspace { display: grid; grid-template-columns: minmax(320px, .8fr) minmax(0, 1.35fr); gap: clamp(36px, 6vw, 88px); align-items: start; }
fieldset { margin: 0; padding: 0; border: 0; min-width: 0; }
fieldset + fieldset { margin-top: 26px; }
legend { padding: 0; margin-bottom: 12px; font: 600 16px/1.5 Sora, sans-serif; letter-spacing: -.45px; }
.platform-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
label, .guide button { display: flex; gap: 8px; align-items: center; cursor: pointer; font-size: 14px; font-weight: 600; }
.platform-grid label, .frameworks label { position: relative; justify-content: center; padding: 6px; min-height: 43px; color: var(--ink2); }
.platform-grid label { border: 1px solid var(--line2); border-radius: 10px; background: var(--surf); }
.platform-grid label:has(:checked) { background: var(--accSoft); border-color: var(--acc); color: var(--ink); }
.platform-grid label:has(:checked) svg { color: var(--acc); }
.frameworks, .tabs { display: flex; padding: 4px; background: var(--surf2); border-radius: 11px; gap: 4px; }
.frameworks label, .tabs button { flex: auto; min-height: 36px; border-radius: 8px; }
.frameworks label:has(:checked), .tabs button[aria-pressed="true"] { background: var(--chipOn); color: var(--chipOnInk); }
input[type="radio"] { position: absolute; inset: 0; height: 100%; width: 100%; margin: 0; opacity: 0; cursor: pointer; }
label:has(input[type="radio"]:focus-visible) { outline: 2px solid var(--acc); outline-offset: 2px; }
label:not(:has(:disabled)):hover, .tabs button:not([aria-pressed="true"]):hover { color: var(--ink); box-shadow: inset 0 0 0 1px var(--acc); }
.features legend { margin-bottom: 6px; }
.features label { min-height: 41px; padding: 6px 4px; gap: 12px; border-radius: 6px; color: var(--ink); }
.features input { margin: 0; width: 17px; height: 17px; accent-color: var(--acc); cursor: pointer; }
.features label:has(:disabled), .features input:disabled { cursor: default; color: var(--ink3); }
.features small { margin-left: auto; font-weight: 500; font-size: 12px; color: var(--ink3); }
.features p { margin: 10px 0 0; font-size: 14px; line-height: 1.55; color: var(--ink2); }
.setup .jump { display: none; }
.guide { min-width: 0; border: 1px solid var(--line); border-radius: 18px; background: var(--surf); box-shadow: var(--shadow); overflow: hidden; }
.guide .summary, .code-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.guide .summary { padding: 24px 26px 20px; }
.channel { font: 500 12px/1.6 'JetBrains Mono', monospace; color: var(--acc); }
.channel.published { color: var(--okText); }
.selection { width: 100%; color: var(--ink2); font-size: 14px; line-height: 1.45; }
.setup .guide h2 { margin: 6px 0 0; font: 600 25px/1.25 Sora, sans-serif; letter-spacing: -.8px; }
.guide button { justify-content: center; }
.guide .copy-guide { min-height: 39px; padding: 8px 14px; color: var(--accInk); background: var(--acc); border-radius: 9px; font-weight: 700; }
.copy-guide:hover { filter: brightness(1.08); }
.tabs { border-radius: 0; padding: 8px 16px; border-block: 1px solid var(--line); }
.tabs button { color: var(--ink2); }
.detail { padding: 22px 26px 26px; overflow-wrap: anywhere; }
.code { background: var(--code); color: var(--codeInk); border-radius: 11px; border: 1px solid var(--line); overflow: hidden; }
.code-bar { padding: 6px 16px; border-bottom: 1px solid var(--line); font: 500 12px/1.6 'JetBrains Mono', monospace; }
.code-bar button { padding: 6px 0; font-size: 12px; font-weight: 500; color: var(--codeKey); }
.code-bar button:hover { text-decoration: underline; }
.code-bar button:focus-visible { outline-color: var(--codeKey); outline-offset: 1px; }
.code pre { margin: 0; padding: 16px; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 420px; overflow: auto; }
.code pre:focus-visible { outline-offset: -3px; outline-color: var(--codeKey); }
.code code { font: 500 12px/1.75 'JetBrains Mono', monospace; }
.detail p { margin: 0; color: var(--ink2); font-size: 14px; }
.detail .message, .detail .caution { margin-top: 14px; }
.detail .caution { background: var(--dangerSoft); color: var(--ink); padding: 12px; line-height: 1.5; border-radius: 8px; }
.detail ul { color: var(--ink2); font-size: 15px; line-height: 1.55; padding-left: 20px; margin: 18px 0; }
.detail li::marker { color: var(--ink3); }
.detail li + li { margin-top: 8px; }
.links { display: flex; gap: 12px 20px; flex-wrap: wrap; }
@media (max-width: 800px) {
  .workspace { grid-template-columns: minmax(0, 1fr); gap: 22px; }
  .setup .jump { display: inline-flex; margin-top: 16px; }
  .setup .jump svg { transform: rotate(90deg); }
}
@media (max-width: 600px) {
  .setup .guide h2 { font-size: 21px !important; }
  .guide .summary, .detail { padding: 18px; }
  .frameworks label { font-size: 13px; padding-inline: 4px; }
  .code pre { padding: 12px; }
}
</style>
