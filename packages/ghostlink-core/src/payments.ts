import { GhostlinkError } from './types.js';
import type { PaymentRequest } from './types.js';

export const unknownPayment = () => new GhostlinkError('PAYMENT_OUTCOME_UNKNOWN', 'The payment may have been submitted. Check your wallet Activity and the network before sending again. Ghostlink will not retry this payment.');

export function validatePayment(input: PaymentRequest): Readonly<PaymentRequest> {
  if (!input || typeof input !== 'object' || Object.keys(input).some(key => !['toAddress', 'amountSompi'].includes(key))) throw new GhostlinkError('INVALID_REQUEST', 'Provide only a recipient and amount. Payment fees are managed by the wallet.');
  if (typeof input.toAddress !== 'string' || !input.toAddress || input.toAddress !== input.toAddress.trim()) throw new GhostlinkError('INVALID_REQUEST', 'Enter the full recipient address without surrounding spaces.');
  if (typeof input.amountSompi !== 'bigint' || input.amountSompi <= 0n || input.amountSompi > 2_870_000_000_000_000_000n) throw new GhostlinkError('INVALID_REQUEST', 'Enter a positive KAS amount within the network supply limit.');
  return Object.freeze({ toAddress: input.toAddress, amountSompi: input.amountSompi });
}

export function paymentIds(value: unknown): readonly string[] {
  if (!Array.isArray(value) || !value.length || value.length > 10_000 || value.some(id => typeof id !== 'string' || !/^[0-9a-f]{64}$/i.test(id)) || new Set(value.map(id => id.toLowerCase())).size !== value.length) throw unknownPayment();
  return Object.freeze(value.map(id => id.toLowerCase()));
}
