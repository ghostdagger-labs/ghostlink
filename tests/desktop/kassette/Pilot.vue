<script setup lang="ts">
import { onMounted, watch } from 'vue'
import { useDesktopGhostlink } from '@ghostdagger/ghostlink-vue'
import { native } from './native'
import { network, production } from './target'

const { client, snapshot } = useDesktopGhostlink()
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Unexpected pilot state')
}

// The test runner supplies steps over a private pipe to the debug build only.
// No sign-in or checkout runs outside the bundled, simulated Testnet fixture.
async function exercise() {
  check(!production && network === 'testnet-10' && client.runtime === 'tauri')
  const [id, guest] = await native<[string, boolean]>('order')
  const caps = await client.checkCapabilities()
  check(caps.protocolVersion === 1 && caps.accountPayments === !guest && caps.guestPayments === guest)
  const status = () => guest ? client.guestPaymentStatus(id) : client.paymentStatus(id)
  for (;;) {
    if (guest) check(!snapshot.value.session && snapshot.value.initialization === 'idle')
    const step = await native<string>('step')
    if (step === 'quit') return
    if (step === 'cancel') {
      check(!guest)
      await client.restoreSession()
      check(!snapshot.value.session && snapshot.value.initialization === 'ready')
      const stop = watch(() => snapshot.value.waiting, value => { if (value) void client.cancel() })
      const outcome = await client.login().then(() => null, err => err.desktopCode)
      stop()
      check(outcome === 'CANCELLED' && !snapshot.value.session)
    } else if (step === 'deny') {
      check(!guest)
      await client.restoreSession()
      const outcome = await client.login().then(() => null, err => err.desktopCode)
      check(outcome === 'DENIED' && !snapshot.value.session)
    } else if (step === 'login') {
      check(!guest)
      await client.restoreSession()
      const identity = await client.login()
      await client.restoreSession()
      check(identity.network === network && snapshot.value.session?.accountId === identity.accountId)
    } else if (step === 'start') {
      check(await status() === null)
      const result = guest ? await client.startGuestPayment(id) : await client.startPayment(id)
      check(result.opened && result.payment.orderId === id && result.payment.status === 'pending')
      check(result.payment.network === network && result.payment.amountSompi === '200000000')
    } else if (step === 'logout') {
      check(!guest)
      await client.disconnect()
      await client.restoreSession()
      check(!snapshot.value.session && !snapshot.value.revocationPending)
    } else {
      check(['pending', 'confirming', 'confirmed', 'reorged'].includes(step))
      const payment = await status()
      check(payment && payment.status === (guest ? 'unknown' : 'submitted'))
      check(payment.verification?.status === step && payment.orderId === id)
      check(guest === ('kind' in payment) && guest !== ('accountId' in payment))
      check(await native<boolean>('delivery') === (step === 'confirmed'))
    }
  }
}
onMounted(() => {
  void exercise().then(() => native('finish', { ok: true }), () => native('finish', { ok: false }))
})
</script>

<template><main>Isolated Testnet fixture</main></template>
