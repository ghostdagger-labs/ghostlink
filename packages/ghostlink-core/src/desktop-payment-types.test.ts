import { describe, expect, it } from 'vitest';
import { parseDesktopPayment, parseDesktopPaymentVerification, type DesktopPayment, type DesktopPaymentVerification } from './desktop-payment-types';
import { accountId } from './protocol';

const fromAddress = 'kaspatest:qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtes5z8rkmpd';
const createdAt = '2026-10-02T12:00:00.000Z';
const checkedAt = '2026-10-02T12:01:00.000Z';
const transactionId = 'b'.repeat(64);
const acceptingBlockHash = 'c'.repeat(64);
const payment: DesktopPayment = {
  clientId: 'app.desktop', orderId: 'demo_order', accountId: accountId(fromAddress, 'testnet-10'),
  network: 'testnet-10', fromAddress, toAddress: fromAddress, amountSompi: '12500000',
  createdAt, updatedAt: createdAt, expiresAt: '2026-10-02T12:05:00.000Z',
  status: 'submitted', walletId: 'kasten', transactionIds: ['a'.repeat(64)],
};
const initial: DesktopPaymentVerification = {
  status: 'pending', transactionId: null, acceptingBlockHash: null, blueScoreDepth: 0, requiredBlueScoreDepth: 12,
  checkedAt: null, grantedAt: null,
};
const confirmed: DesktopPaymentVerification = {
  ...initial, status: 'confirmed', transactionId, acceptingBlockHash, blueScoreDepth: 12, checkedAt, grantedAt: checkedAt,
};

describe('independent desktop payment verification', () => {
  it('provides an independent snapshot parser for trusted hosts', () => {
    expect(parseDesktopPaymentVerification(confirmed)).toEqual(confirmed);
    expect(parseDesktopPaymentVerification(initial, true)).toEqual(initial);
    expect(() => parseDesktopPaymentVerification(confirmed, true)).toThrow();
  });

  it('preserves the legacy receipt and freezes a separate snapshot', () => {
    expect(parseDesktopPayment(payment)).toStrictEqual(payment);
    const input = { ...confirmed };
    const parsed = parseDesktopPayment({ ...payment, verification: input });
    expect(Object.isFrozen(parsed.verification)).toBe(true);
    input.status = 'pending';
    expect(parsed.verification).toEqual(confirmed);
    expect(parsed.status).toBe('submitted');
    expect(parsed.transactionIds).toEqual(payment.transactionIds);
  });

  it.each(['unknown', 'rejected'])('can confirm independently of a %s wallet outcome', status => {
    const parsed = parseDesktopPayment({ ...payment, status, transactionIds: [], verification: confirmed });
    expect(parsed.status).toBe(status);
    expect(parsed.transactionIds).toEqual([]);
    expect(parsed.verification).toEqual(confirmed);
  });

  it.each(['pending', 'denied', 'expired'])('accepts only the initial snapshot for %s orders', status => {
    const order = { ...payment, status, walletId: null, transactionIds: [] };
    expect(parseDesktopPayment({ ...order, verification: initial }).verification).toEqual(initial);
    for (const verification of [confirmed, { ...initial, checkedAt }, { ...initial, status: 'unavailable', checkedAt }]) {
      expect(() => parseDesktopPayment({ ...order, verification })).toThrow();
    }
  });

  it.each(['pending', 'reorged', 'conflict', 'unavailable'])('keeps the original grant after a %s observation', status => {
    const verification = { ...initial, status, checkedAt, grantedAt: createdAt };
    expect(parseDesktopPayment({ ...payment, verification }).verification).toEqual(verification);
  });

  it('allows a new confirming block below threshold after a previous grant', () => {
    const verification = { ...confirmed, status: 'confirming', blueScoreDepth: 11 };
    expect(parseDesktopPayment({ ...payment, verification }).verification).toEqual(verification);
  });

  it.each([
    null, undefined, [], {}, { ...initial, accessToken: 'secret' }, { ...initial, status: 'paid' },
    { ...initial, requiredBlueScoreDepth: 0 }, { ...initial, requiredBlueScoreDepth: 1.1 },
    { ...initial, blueScoreDepth: Number.MAX_SAFE_INTEGER + 1 }, { ...initial, blueScoreDepth: -1 },
    { ...initial, status: 'unavailable' }, { ...initial, status: 'reorged', checkedAt, transactionId },
    { ...initial, status: 'conflict', checkedAt, acceptingBlockHash }, { ...initial, grantedAt: checkedAt },
    { ...initial, checkedAt: '2026-10-02' }, { ...initial, checkedAt, grantedAt: 'invalid' },
    { ...confirmed, checkedAt: null }, { ...confirmed, grantedAt: null },
    { ...confirmed, grantedAt: '2026-10-02T11:59:59.000Z' }, { ...confirmed, grantedAt: '2026-10-02T12:01:01.000Z' },
    { ...confirmed, blueScoreDepth: 11 }, { ...confirmed, status: 'confirming' },
    { ...confirmed, transactionId: transactionId.toUpperCase() }, { ...confirmed, acceptingBlockHash: null },
    { ...confirmed, acceptingBlockHash: 'x'.repeat(64) }, { ...confirmed, status: 'pending' },
    { ...confirmed, status: 'unavailable', transactionId: null, acceptingBlockHash: null },
  ])('rejects malformed verification snapshots (%#)', verification => {
    expect(() => parseDesktopPayment({ ...payment, verification })).toThrow();
  });
});
