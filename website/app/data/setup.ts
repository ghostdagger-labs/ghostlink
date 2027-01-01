import { desktopRevision, desktopSource, guideUrl, releaseVersion, repositoryUrl } from './release';

export const platforms = { web: 'Web', tauri: 'Tauri', electron: 'Electron', rust: 'Native Rust' };
export type Platform = keyof typeof platforms;
export const frameworks = ['Vue', 'React', 'TypeScript', 'Nuxt'] as const;
export type Framework = (typeof frameworks)[number];
export interface Setup {
  platform: Platform;
  framework: Framework;
  login: boolean;
  account: boolean;
  guest: boolean;
  verification: boolean;
}
interface Section {
  file: string;
  code: string;
  steps: string[];
  links: { label: string; href: string }[];
}

const guide = (slug: string, label: string) => ({ label, href: guideUrl(slug) });
const source = (path: string, label: string) => ({ label, href: desktopSource + '/' + path });

function install({ platform, framework, login, account, guest }: Setup): Section {
  const binding = framework === 'React' ? 'react' : framework === 'TypeScript' ? null : 'vue';
  if (platform === 'web') {
    const npm = (name: string) => `@ghostdagger/ghostlink-${name}@${releaseVersion}`;
    return {
      file: 'Terminal',
      code: `# Frontend
npm install --save-exact ${npm('core')}${binding ? ' ' + npm(binding) : ''}

# Node 24 backend
npm install --save-exact ${npm('server')}`,
      steps: [
        {
          Vue: 'Use Vue 3.5 or later in the Vue 3 series. Mount one provider above your login controls.',
          Nuxt: 'Use the Vue binding in Nuxt. Run both commands in your app if Nitro hosts the backend.',
          React: 'Use React and React DOM 18.3 or 19. Mount one provider above your login controls.',
          TypeScript: 'Use your own controls with the framework-neutral client. No UI binding is required.',
        }[framework],
        'Keep all Ghostlink packages on the same exact version. Serve the login routes and your app from the same HTTPS origin.',
      ],
      links: [guide(framework.toLowerCase(), framework + ' guide'), guide('installation', 'Requirements')],
    };
  }

  const commands = [
    'git clone ' + repositoryUrl + '.git',
    'cd ghostlink',
    'git checkout --detach ' + desktopRevision,
    'pnpm install --frozen-lockfile',
    'pnpm build:desktop',
  ];
  if (binding && platform !== 'rust') commands.push(`pnpm --filter @ghostdagger/ghostlink-${binding} build`);
  if (platform === 'electron') commands.push('npm --prefix examples/electron ci', 'npm --prefix examples/electron run build');
  else commands.push('cargo check --locked --manifest-path crates/' +
    (platform === 'tauri' ? 'tauri-plugin-ghostlink' : 'ghostlink-desktop') + '/Cargo.toml');
  const links = {
    tauri: source('crates/tauri-plugin-ghostlink', 'Tauri plugin'),
    electron: source('packages/ghostlink-desktop/electron', 'Electron host'),
    rust: source('crates/ghostlink-desktop', 'Rust client'),
  };
  const permissions = [login ? 'ghostlink:sign-in' : 'ghostlink:allow-desktop-capabilities'];
  if (account) permissions.push('ghostlink:account-payments');
  if (guest) permissions.push('ghostlink:guest-payments');
  return {
    file: 'Terminal', code: commands.join('\n'),
    steps: [
      'Use Node 24, pnpm 11.7.0, stable Rust, OpenSSL and the host build tools. Build the host, UI, browser page and backend together. The desktop SDK is available from source only.',
      {
        tauri: 'Register tauri-plugin-ghostlink by path in your Tauri v2 app. Use @tauri-apps/api v2 in its UI. Enable the matching native options and grant only the local main webview ' + permissions.join(', ') + '.',
        electron: 'Build the Rust helper with your registered origin, client ID and network. Pin its signed digest and bind one isolated window with the /electron/main and /electron/preload exports. Keep Node out of the renderer.',
        rust: 'Add crates/ghostlink-desktop as a Cargo path dependency. Run the client in the native process with Tokio I/O and timers enabled.',
      }[platform],
      ...(platform !== 'rust' ? ['Resolve the UI package imports from this checkout. The released web bindings lack desktop support.'] : []),
    ],
    links: [links[platform], guide('desktop', 'Desktop guide'), guide('desktop-acceptance', 'Release readiness')],
  };
}

function rustClient({ login, account, guest }: Setup): string {
  const parts = [`use ghostlink_desktop::DesktopClient;

fn client() -> ghostlink_desktop::Result<DesktopClient> {
    DesktopClient::new("https://app.example", "my-app", "testnet-10")
}`];
  if (login) parts.push(`async fn sign_in(
    client: &DesktopClient,
    open: impl FnOnce(&str) -> std::io::Result<()>,
) -> Result<ghostlink_desktop::AuthSession, Box<dyn std::error::Error>> {
    let pending = client.start().await?;
    open(pending.authorization_url())?;
    Ok(pending.finish().await?)
}`);
  for (const isGuest of [false, true]) {
    if (isGuest ? !guest : !account) continue;
    const method = isGuest ? 'start_guest_payment' : 'start_payment';
    parts.push(`async fn ${method}(
    client: &DesktopClient,
    order_id: &str,${isGuest ? '\n    token: &str,' : ''}
    open: impl FnOnce(&str) -> std::io::Result<()>,
) -> Result<ghostlink_desktop::${isGuest ? 'Guest' : 'Desktop'}Payment, Box<dyn std::error::Error>> {
    let start = client.${method}(order_id${isGuest ? ', token' : ''}).await?;
    if let Some(url) = start.authorization_url() {
        open(url)?;
    }
    Ok(start.payment)
}`);
  }
  return parts.join('\n\n');
}

function clientCode(options: Setup): string {
  const { platform, framework, login } = options;
  if (platform === 'rust') return rustClient(options);
  const react = framework === 'React';
  const headless = framework === 'TypeScript';
  const nuxt = framework === 'Nuxt';
  const imports = [`import '@ghostdagger/ghostlink-core/styles.css';`];
  const controls = login ? ', GhostlinkConnectButton, GhostlinkModal' : '';
  if (!headless) imports.push(`import { GhostlinkProvider${controls} } from '@ghostdagger/ghostlink-${react ? 'react' : 'vue'}';`);
  if (react) imports.push("import { useState, type ReactNode } from 'react';");
  let create: string;
  if (platform === 'web') {
    imports.push("import { createGhostlink } from '@ghostdagger/ghostlink-core';");
    if (nuxt) imports.push("import { useRuntimeConfig } from 'nuxt/app';");
    create = `createGhostlink({
  app: { name: 'My app', url: ${nuxt ? 'String(useRuntimeConfig().public.appOrigin)' : "'https://app.example'"} },
  network: 'testnet-10',
})`;
  } else if (platform === 'tauri') {
    imports.push("import * as core from '@tauri-apps/api/core';",
      "import { createTauriClient } from '@ghostdagger/ghostlink-desktop/tauri';");
    create = `createTauriClient({ plugin: true, core${!login ? ', restoreOnAttach: false' : ''} })`;
  } else {
    imports.push("import { createElectronClient } from '@ghostdagger/ghostlink-desktop/electron';");
    create = `createElectronClient(${!login ? '{ restoreOnAttach: false }' : ''})`;
  }
  const setup = imports.join('\n');
  if (react) return `${setup}

export function Wallet({ children }: { children: ReactNode }) {
  const [client] = useState(() => ${create.replaceAll('\n', '\n  ')});
  return (
    <GhostlinkProvider client={client}>${login ? '\n      <GhostlinkConnectButton />\n      <GhostlinkModal />' : ''}
      {children}
    </GhostlinkProvider>
  );
}`;
  if (!headless) return `<script setup lang="ts">
${setup}

const client = ${create};
</script>

<template>
  <GhostlinkProvider :client="client">${login ? '\n    <GhostlinkConnectButton />\n    <GhostlinkModal />' : ''}
    <slot />
  </GhostlinkProvider>
</template>`;

  let code = `${setup}

export const client = ${create};
// Attach once on mount. Call release() on unmount.
export const release = client.attach();`;
  if (platform === 'web') code += `

export async function signIn() {
  await client.connect('kasware');
  await client.prepareAuthentication();
  const message = client.getSnapshot().challenge?.message;
  if (!message || !window.confirm(message)) return client.close();
  return client.authenticate();
}`;
  else if (login) code += '\n\nexport const signIn = () => client.login();';
  return code;
}

function client(options: Setup): Section {
  const { framework, platform, login, guest, account } = options;
  const web = platform === 'web';
  const rust = platform === 'rust';
  const steps: string[] = [];
  if (!rust && framework !== 'TypeScript') {
    steps.push(`Use ${web ? 'useGhostlink()' : 'useDesktopGhostlink()'} in a descendant to read the client and snapshot. The provider owns attachment.`);
  }
  if (web && framework === 'Nuxt') steps.push('Define public.appOrigin in runtime config. Create a fresh client for each SSR request.');
  if (rust) steps.push('Share one client. Supply a trusted system browser opener. Keep handoff URLs and OS credentials in Rust.');
  if (login) steps.push(rust
    ? 'Check client.session().await before offering login. Start only on user action and await finish even after cancellation.'
    : 'Wait for initialization to be ready before using the session. Start sign-in only from a user action.');
  if (account) steps.push(web
    ? 'For each reviewed transfer, check the live account, network and wallet capability. Call client.sendPayment({ toAddress, amountSompi }) with bigint sompi. Retain every transaction ID.'
    : `For a signed-in account use ${rust ? 'start_payment' : 'client.startPayment(orderId)'}. Read the same order with ${rust ? 'payment_status' : 'client.paymentStatus(orderId)'}.`);
  if (guest) steps.push(`Keep the guest credential in the native host. Use ${rust ? 'start_guest_payment and guest_payment_status' : 'client.startGuestPayment(orderId) and client.guestPaymentStatus(orderId)'} without signing in.`);
  if (account || guest) steps.push('Require a separate user action and wallet approval for every send. Never retry a payment automatically.');
  return {
    file: rust ? 'wallet.rs' : framework === 'React' ? 'Wallet.tsx' : framework === 'TypeScript' ? 'wallet.ts' : 'Wallet.vue',
    code: clientCode(options), steps,
    links: web ? [guide(framework.toLowerCase(), framework + ' guide'), ...(account ? [guide('transactions', 'Signing and transfers')] : [])] :
      [guide('desktop-wallets', 'Wallet eligibility'), ...(account ? [guide('desktop-payments', 'Account payments')] : []),
        ...(guest ? [guide('desktop-guest', 'Guest checkout')] : [])],
  };
}

function backend({ platform, framework, login, account, guest, verification }: Setup): Section {
  const web = platform === 'web';
  const payments = account || guest;
  const steps = ['Use your trusted HTTPS origin and the same network on both sides. Mount auth.handle(request) at /auth/ghostlink/* on Node 24 with persistent storage.'];
  if (web) {
    if (framework === 'Nuxt') steps.push('Use a server-only Nitro catch-all route. Preserve cookies and include the verifier WASM in the production build.');
    steps.push('Check auth.getSession(request) on every protected request and enforce your own access and CSRF rules.');
    if (account) steps.push('Verify payments independently on your backend before delivery. A wallet submission only reports transaction IDs. Ghostlink’s hosted order worker handles desktop orders only.');
  } else {
    steps.push('Serve the top-level approval page from examples/desktop/browser at /desktop. Register the same client ID in the host. Keep browser cookies separate from native credentials.');
    if (login) steps.push('Check auth.getDesktopSession(request, clientId) for protected account data. A login signature grants no spending authority.');
    if (account) steps.push('Implement resolveOrder with a read-only lookup. Verify account ownership and return exact terms for the persisted order ID.');
    if (guest) steps.push('Use createDesktopGuestCredential() on the server. Send the token privately to the host. Return only the hash, expiry and order terms from resolveGuestOrder.');
    if (verification) {
      steps.push('Reserve a unique address per invoice. Configure a trusted history source and positive blue score depth before issuing orders. Stop startup if auth.paymentVerification is missing. Run its reconcileDue() method on a supervised worker.');
      const checks = [account && 'getDesktopPaymentEntitlement', guest && 'getDesktopGuestPaymentEntitlement'].filter(Boolean);
      steps.push('Check ' + checks.join(' or ') + ' on each access. Deny stale or missing evidence and deduplicate delivery with the grant’s idempotency key.');
    } else if (payments) steps.push('Approval only. Orders created without verification cannot gain an entitlement later. Never unlock a purchase from a receipt.');
  }
  const settings = [
    ...(account ? ['resolveOrder: () => null, // Supply your account lookup'] : []),
    ...(guest ? ['resolveGuestOrder: () => null, // Supply your guest lookup'] : []),
    ...(verification ? ['verification: {', "  source: createKaspaRestSource({ origin: 'https://indexer.example', network }),", '  requiredBlueScoreDepth: 10, // Example policy', '},'] : []),
  ];
  return {
    file: 'server.ts',
    code: `import { createGhostlinkServer, createSqliteStorage${verification ? ', createKaspaRestSource' : ''} } from '@ghostdagger/ghostlink-server';

const network = 'testnet-10';
const origin = 'https://app.example';
export const auth = createGhostlinkServer({
  origin,
  loginUri: origin + '/${web ? 'login' : 'desktop'}',
  networks: [network],
  storage: createSqliteStorage('./auth.sqlite'),${web ? '' : `
  desktop: {
    clients: [{ clientId: 'my-app', name: 'My app' }],${payments ? `
    payments: {
      ${settings.join('\n      ')}
    },` : ''}
  },`}
});`,
    steps,
    links: web ? [guide('node', 'Node server'), guide('postgres', 'Postgres')] : [
      source('examples/desktop', 'Hosted service'), payments
        ? guide('desktop-verification', 'Verification guide')
        : guide('desktop-login', 'Sign-in guide'),
    ],
  };
}

export function setupPlan(options: Setup) {
  return { install: install(options), client: client(options), backend: backend(options) };
}

export function setupLabel(options: Setup) {
  const { platform, framework } = options;
  return `${platforms[platform]}${platform === 'rust' ? '' : ' · ' + framework} · ${platform === 'web' ? 'npm ' + releaseVersion : 'Source preview'}`;
}
