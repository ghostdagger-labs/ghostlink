import { startHarness } from '../tests/kasten/harness';
const harness = await startHarness('vue');
console.log(`Kasten payment harness: ${harness.origin}`);
console.log('Select Testnet 10 in the app and Kasten Dev. No payment is sent automatically.');
console.log('Trust the temporary local HTTPS certificate in your test browser before connecting.');
console.log('Use a dedicated funded Testnet 10 wallet. Mainnet payments and publication require separate approval.');
const close = async () => { await harness.close(); process.exit(0); };
process.once('SIGINT', close); process.once('SIGTERM', close);
