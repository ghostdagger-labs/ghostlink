import { GhostlinkError, paymentIds, validatePayment } from '@ghostdagger/ghostlink-core';
import type { AuthSession, DesktopPayment, Network, PaymentRequest } from '@ghostdagger/ghostlink-core';
import { validateKaspaAddress } from './crypto.js';
import type { DesktopPaymentRecord, DesktopPaymentStorage, DesktopVerificationStorage } from './storage.js';
import { createDesktopVerification, type DesktopVerificationConfig } from './verification.js';
import { hash, hexToken, token } from './tokens.js';

/** A quote from the application's trusted order service. Fees are managed by the wallet. */
export interface DesktopOrder extends PaymentRequest {
  network: Network;
  /** Optional earlier order deadline in Unix milliseconds. */
  expiresAt?: number;
}

/** Opt in only with an order lookup that enforces ownership and eligibility on the backend. */
export interface DesktopPaymentConfig {
  /** Enable independent reconciliation only for newly issued, unique-address invoices. */
  verification?: DesktopVerificationConfig;
  /** Return null for unavailable orders. May run concurrently. Never submit, charge or fulfill here. */
  resolveOrder(input: Readonly<{ clientId: string; orderId: string; session: Readonly<AuthSession> }>):
    DesktopOrder | null | Promise<DesktopOrder | null>;
}

interface Policy {
  origin: URL;
  page: string;
  clients: ReadonlyMap<string, string>;
  storage?: DesktopPaymentStorage;
  verificationStorage?: DesktopVerificationStorage;
  networks: readonly Network[];
  now(): number;
  idleMs: number;
}
type Body = Record<string, unknown>;
function invalid(): never {
  throw new GhostlinkError('INVALID_REQUEST', 'Invalid desktop payment request.');
}
function inactive(): never {
  throw new GhostlinkError('EXPIRED', 'Payment unavailable. Check the order status in the desktop app.');
}
function fields(body: Body, ...names: string[]) {
  if (Object.keys(body).length !== names.length || !names.every(name => Object.hasOwn(body, name))) invalid();
}

// Explicit projection keeps capabilities, internal storage columns and session bindings private.
function receipt(r: DesktopPaymentRecord): DesktopPayment {
  return {
    clientId: r.clientId, orderId: r.orderId, accountId: r.accountId, network: r.network,
    fromAddress: r.fromAddress, toAddress: r.toAddress, amountSompi: r.amountSompi,
    createdAt: new Date(r.createdAt).toISOString(), expiresAt: new Date(r.expiresAt).toISOString(),
    updatedAt: new Date(r.updatedAt).toISOString(), status: r.status,
    walletId: r.walletId, transactionIds: r.transactionIds,
  };
}

export function createDesktopPayments(config: DesktopPaymentConfig, policy: Policy) {
  const { resolveOrder } = config;
  const { origin, page, clients, now, idleMs, networks } = policy;
  if (!policy.storage || typeof resolveOrder !== 'function') throw new Error('Desktop payments require payment storage and a trusted order resolver.');
  const store = policy.storage;
  const verification = config.verification === undefined ? undefined : createDesktopVerification(config.verification, {
    storage: policy.verificationStorage, clients, networks, now,
  });
  async function currentReceipt(payment: DesktopPaymentRecord) {
    const row = await verification?.store.load(payment.clientId, payment.orderId);
    if (!row || !verification) return receipt(payment);
    if (row.payment.accountId !== payment.accountId) inactive();
    return { ...receipt(row.payment), verification: verification.project(row) };
  }
  const handle = (id: string) => hash(origin.origin + '|payment|' + id);
  const reporter = (browser: string, id: string) => hash(origin.origin + '|payment-report|' + browser + '|' + id);

  async function native(endpoint: string, body: Body, sessionHash: string, session: AuthSession) {
    fields(body, 'clientId', 'orderId');
    const { clientId, orderId } = body;
    if (typeof clientId !== 'string' || typeof orderId !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(orderId)) invalid();
    const read = () => store.read(clientId, orderId, session.accountId, now(), idleMs);
    const existing = await read();
    // Once issued, even a second start request is only a status lookup. Never reissue a link.
    if (existing || endpoint === '/desktop/payments/status') return { payment: existing ? await currentReceipt(existing) : null };
    const order = await resolveOrder(Object.freeze({ clientId, orderId, session: Object.freeze({ ...session }) }));
    if (!order) inactive();
    const { network, expiresAt: deadline, ...terms } = order;
    if (network !== session.network || (deadline !== undefined && !Number.isSafeInteger(deadline))) invalid();
    const { toAddress, amountSompi } = validatePayment(terms);
    validateKaspaAddress(toAddress, network);
    if (verification && toAddress === session.address) invalid();
    if (deadline !== undefined && deadline <= now()) inactive();
    const baseline = await verification?.prepare(network, toAddress);
    const time = now();
    const expiresAt = Math.min(time + 300_000, deadline ?? Infinity, Date.parse(session.expiresAt), Date.parse(session.idleExpiresAt));
    if (time >= expiresAt) inactive();
    const record: DesktopPaymentRecord = {
      clientId, orderId, network, accountId: session.accountId, fromAddress: session.address,
      toAddress, amountSompi: amountSompi.toString(), createdAt: time, updatedAt: time, expiresAt,
      status: 'pending', walletId: null, transactionIds: [],
    };
    const id = token();
    const created = verification && baseline
      ? await verification.store.create(record, sessionHash, handle(id), time, idleMs, baseline.initial, baseline.startBlueScore)
      : await store.create(record, sessionHash, handle(id), time, idleMs);
    if (created) {
      const payment = baseline ? { ...receipt(record), verification: baseline.initial } : receipt(record);
      return { payment, authorizationUrl: origin.origin + page + '#payment=' + id };
    }
    // Another process may have won the insert, or the session may have been revoked.
    const winner = await read();
    if (!winner) inactive();
    return { payment: await currentReceipt(winner) };
  }

  async function browser(endpoint: string, body: Body, browserHash: string) {
    if (endpoint === '/desktop/payments/report') {
      fields(body, 'reportToken', 'status', 'transactionIds');
      const { reportToken, status, transactionIds } = body;
      if (!hexToken(reportToken) || !Array.isArray(transactionIds) ||
          (status !== 'submitted' && status !== 'rejected' && status !== 'unknown') ||
          (status !== 'submitted' && transactionIds.length)) invalid();
      let ids: readonly string[] = [];
      if (status === 'submitted') {
        try { ids = paymentIds(transactionIds); } catch { invalid(); }
      }
      if (!await store.report(reporter(browserHash, reportToken), status, ids, now())) inactive();
      return { ok: true };
    }
    const claim = endpoint === '/desktop/payments/claim';
    if (claim) fields(body, 'requestId', 'walletId', 'accountId');
    else fields(body, 'requestId');
    if (!hexToken(body.requestId)) invalid();
    const key = handle(body.requestId);
    const record = await store.inspect(key, now(), idleMs);
    if (!record || !networks.includes(record.network) || !clients.has(record.clientId)) inactive();
    if (endpoint === '/desktop/payments/inspect') return { clientName: clients.get(record.clientId), payment: receipt(record) };
    if (!claim) {
      if (!await store.deny(key, now(), idleMs)) inactive();
      return { ok: true };
    }
    const { walletId, accountId } = body;
    if (accountId !== record.accountId || (walletId !== 'kasware' && walletId !== 'kastle' && walletId !== 'kasten') ||
        (walletId !== 'kasware' && record.network === 'testnet-11') ||
        (walletId !== 'kasten' && BigInt(record.amountSompi) > BigInt(Number.MAX_SAFE_INTEGER))) invalid();
    // Persist unknown BEFORE giving one browser permission to invoke the wallet. Neither a lost
    // response nor a wallet timeout can transition the order back to pending.
    const reportToken = token();
    if (!await store.claim(key, walletId, reporter(browserHash, reportToken), now(), idleMs)) inactive();
    return { reportToken };
  }
  return {
    native, browser, verification,
    route(endpoint: string) {
      if (['/desktop/payments/start', '/desktop/payments/status'].includes(endpoint)) return 'native';
      if (['/desktop/payments/inspect', '/desktop/payments/claim', '/desktop/payments/deny', '/desktop/payments/report'].includes(endpoint)) return 'browser';
    },
  };
}
