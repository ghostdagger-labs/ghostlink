import { desktopWalletEligibility, isNetwork, GhostlinkError, paymentIds, validatePayment } from '@ghostdagger/ghostlink-core';
import type { AuthSession, DesktopGuestPayment, DesktopPayment, Network, PaymentRequest } from '@ghostdagger/ghostlink-core';
import { validateKaspaAddress } from './crypto.js';
import type { DesktopGuestPaymentStorage, DesktopPaymentRecord, DesktopPaymentStorage, DesktopVerificationStorage } from './storage.js';
import { createDesktopVerification, type DesktopVerificationConfig } from './verification.js';
import { guestAuthority, guestDenied, type DesktopGuestResolver } from './guest.js';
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
  /** Enable guest checkout independently with expiring, order-specific credentials. */
  resolveGuestOrder?: DesktopGuestResolver;
  /** Return null for unavailable orders. May run concurrently. Never submit, charge or fulfill here. */
  resolveOrder?(input: Readonly<{ clientId: string; orderId: string; session: Readonly<AuthSession> }>):
    DesktopOrder | null | Promise<DesktopOrder | null>;
}

interface Policy {
  origin: URL;
  page: string;
  clients: ReadonlyMap<string, string>;
  storage?: DesktopPaymentStorage;
  guestStorage?: DesktopGuestPaymentStorage;
  verificationStorage?: DesktopVerificationStorage;
  networks: readonly Network[];
  now(): number;
  idleMs: number;
  limitNewPayment(clientId: string, owner: string): Promise<void>;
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
function receipt(r: DesktopPaymentRecord): DesktopPayment | DesktopGuestPayment {
  return {
    ...(r.accountId.startsWith('guest:') ? { kind: 'guest' as const } : { accountId: r.accountId, fromAddress: r.fromAddress }),
    clientId: r.clientId, orderId: r.orderId, network: r.network,
    toAddress: r.toAddress, amountSompi: r.amountSompi,
    createdAt: new Date(r.createdAt).toISOString(), expiresAt: new Date(r.expiresAt).toISOString(),
    updatedAt: new Date(r.updatedAt).toISOString(), status: r.status,
    walletId: r.walletId, transactionIds: r.transactionIds,
  };
}

export function createDesktopPayments(config: DesktopPaymentConfig, policy: Policy) {
  const { resolveOrder, resolveGuestOrder } = config;
  const { origin, page, clients, now, idleMs, networks } = policy;
  if (!policy.storage || (!resolveOrder && !resolveGuestOrder) ||
    (resolveOrder !== undefined && typeof resolveOrder !== 'function')) throw new Error('Desktop payments require payment storage and a trusted order resolver.');
  const store = policy.storage;
  const guestStore = policy.guestStorage;
  if (resolveGuestOrder !== undefined && (typeof resolveGuestOrder !== 'function' || !guestStore)) {
    throw new Error('Guest checkout requires guest payment storage and a trusted guest resolver.');
  }
  const authorizeGuest = resolveGuestOrder && guestAuthority(resolveGuestOrder, origin.origin, now);
  const verification = config.verification === undefined ? undefined : createDesktopVerification(config.verification, {
    storage: policy.verificationStorage, clients, networks, now,
  });
  async function currentReceipt(payment: DesktopPaymentRecord) {
    const row = await verification?.store.load(payment.clientId, payment.orderId);
    if (!row || !verification) return receipt(payment);
    if (row.payment.accountId !== payment.accountId) inactive();
    return { ...receipt(row.payment), verification: verification.project(row) };
  }
  const handle = (guest: boolean, id: string) => hash(origin.origin + (guest ? '|guest|' : '|payment|') + id);
  const reporter = (guest: boolean, browser: string, id: string) =>
    hash(origin.origin + (guest ? '|guest-report|' : '|payment-report|') + browser + '|' + id);

  type Authentication = { sessionHash: string; session: AuthSession } | { guestToken: string };
  async function native(endpoint: string, body: Body, auth: Authentication) {
    const guest = 'guestToken' in auth;
    fields(body, 'clientId', 'orderId', ...guest ? ['network'] : []);
    const { clientId, orderId } = body;
    if (typeof clientId !== 'string' || typeof orderId !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(orderId)) invalid();
    const session = guest ? undefined : auth.session;
    const requested = session?.network ?? body.network;
    if (!isNetwork(requested) || !networks.includes(requested)) invalid();
    const guestAccess = () => guest ? authorizeGuest?.(clientId, orderId, requested, { token: auth.guestToken }) : null;
    const grant = await guestAccess();
    if (guest && !grant) guestDenied();
    const owner = grant?.owner ?? session!.accountId;
    const read = () => guest ? guestStore!.read(clientId, orderId, owner, now())
      : store.read(clientId, orderId, owner, now(), idleMs);
    async function existingReceipt(record: DesktopPaymentRecord) {
      const payment = await currentReceipt(record);
      if (guest && !(await guestAccess())?.canRead(record)) guestDenied();
      return { payment };
    }
    const existing = await read();
    // Once issued, even a second start request is only a status lookup. Never reissue a link.
    if (existing) return existingReceipt(existing);
    // Recovery can never allocate a new order, even when the original record is missing.
    if (grant?.recovery) guestDenied();
    if (endpoint.endsWith('/status')) return { payment: null };
    // Charge attempts before resolving account orders or doing an indexer
    // preflight, including concurrent requests and failed upstream checks.
    await policy.limitNewPayment(clientId, owner);
    const order = grant ? grant.order :
      await resolveOrder!(Object.freeze({ clientId, orderId, session: Object.freeze({ ...session! }) }));
    if (!order) inactive();
    const { network, expiresAt: deadline, ...terms } = order;
    if (network !== requested || (deadline !== undefined && !Number.isSafeInteger(deadline))) invalid();
    const { toAddress, amountSompi } = validatePayment(terms);
    validateKaspaAddress(toAddress, network);
    if (verification && toAddress === session?.address) invalid();
    if (deadline !== undefined && deadline <= now()) inactive();
    const baseline = await verification?.prepare(network, toAddress);
    // A merchant can revoke or rotate the credential during an indexer preflight.
    // Never extend the original deadline or substitute revised terms on this request.
    let validUntil: number;
    if (grant) {
      const current = await authorizeGuest?.(clientId, orderId, network, { owner });
      if (!current || current.order.toAddress !== toAddress || current.order.amountSompi !== amountSompi ||
          (current.order.expiresAt !== undefined && !Number.isSafeInteger(current.order.expiresAt))) guestDenied();
      validUntil = Math.min(grant.tokenExpiresAt, current.tokenExpiresAt, current.order.expiresAt ?? Infinity);
    } else validUntil = Math.min(Date.parse(session!.expiresAt), Date.parse(session!.idleExpiresAt));
    const time = now();
    const expiresAt = Math.min(time + 300_000, deadline ?? Infinity, validUntil);
    if (time >= expiresAt) inactive();
    const record: DesktopPaymentRecord = {
      clientId, orderId, network, accountId: owner, fromAddress: session?.address ?? '',
      toAddress, amountSompi: amountSompi.toString(), createdAt: time, updatedAt: time, expiresAt,
      status: 'pending', walletId: null, transactionIds: [],
    };
    const id = token();
    const key = handle(guest, id);
    const created = guest
      ? await guestStore!.create(record, key, time, baseline?.initial, baseline?.startBlueScore)
      : verification && baseline
        ? await verification.store.create(record, auth.sessionHash, key, time, idleMs, baseline.initial, baseline.startBlueScore)
        : await store.create(record, auth.sessionHash, key, time, idleMs);
    if (created) {
      const payment = baseline ? { ...receipt(record), verification: baseline.initial } : receipt(record);
      return { payment, authorizationUrl: origin.origin + page + (guest ? '#guest=' : '#payment=') + id };
    }
    // Another process may have won the insert, or the session may have been revoked.
    const winner = await read();
    if (!winner) inactive();
    return existingReceipt(winner);
  }

  async function browser(endpoint: string, body: Body, browserHash: string) {
    const guest = endpoint.startsWith('/desktop/guest-payments/');
    if (endpoint.endsWith('/report')) {
      fields(body, 'reportToken', 'status', 'transactionIds');
      const { reportToken, status, transactionIds } = body;
      if (!hexToken(reportToken) || !Array.isArray(transactionIds) ||
          (status !== 'submitted' && status !== 'rejected' && status !== 'unknown') ||
          (status !== 'submitted' && transactionIds.length)) invalid();
      let ids: readonly string[] = [];
      if (status === 'submitted') {
        try { ids = paymentIds(transactionIds); } catch { invalid(); }
      }
      if (!await store.report(reporter(guest, browserHash, reportToken), status, ids, now())) inactive();
      return { ok: true };
    }
    const claim = endpoint.endsWith('/claim');
    if (claim) fields(body, 'requestId', 'walletId', ...guest ? [] : ['accountId']);
    else fields(body, 'requestId');
    if (!hexToken(body.requestId)) invalid();
    const key = handle(guest, body.requestId);
    const record = guest ? await guestStore!.inspect(key, now()) : await store.inspect(key, now(), idleMs);
    if (!record || !networks.includes(record.network) || !clients.has(record.clientId)) inactive();
    const guestActive = () => authorizeGuest?.(record.clientId, record.orderId, record.network, { owner: record.accountId });
    if (guest && !await guestActive()) guestDenied();
    if (endpoint.endsWith('/inspect')) return { clientName: clients.get(record.clientId), payment: receipt(record) };
    if (!claim) {
      if (!(guest ? await guestStore!.deny(key, now()) : await store.deny(key, now(), idleMs))) inactive();
      return { ok: true };
    }
    const { walletId, accountId } = body;
    if ((!guest && accountId !== record.accountId) ||
      (walletId !== 'kasware' && walletId !== 'kastle' && walletId !== 'kasten') ||
      !desktopWalletEligibility(walletId, record.network, guest ? 'guest-payment' : 'payment', BigInt(record.amountSompi)).eligible) invalid();
    // Persist unknown BEFORE giving one browser permission to invoke the wallet. Neither a lost
    // response nor a wallet timeout can transition the order back to pending.
    const reportToken = token();
    const reportHash = reporter(guest, browserHash, reportToken);
    const claimed = guest ? await guestStore!.claim(key, walletId, reportHash, now())
      : await store.claim(key, walletId, reportHash, now(), idleMs);
    if (!claimed) inactive();
    // Guest authority is merchant-owned and can change while the claim commits.
    // Withhold the handoff on revocation. As with a lost response, keep it unknown.
    if (guest && !await guestActive()) guestDenied();
    return { reportToken };
  }
  return {
    native, browser, verification, authorizeGuest,
    route(endpoint: string) {
      const match = /^\/desktop\/(payments|guest-payments)\/(start|status|inspect|claim|deny|report)$/.exec(endpoint);
      if (!match || !(match[1] === 'payments' ? resolveOrder : authorizeGuest)) return;
      return match[2] === 'start' || match[2] === 'status' ? 'native' : 'browser';
    },
  };
}
