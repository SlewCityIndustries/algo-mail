// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { z } from 'zod';
import { HTTPFacilitatorClient } from '@x402/core/server';
import {
  decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader,
} from '@x402/core/http';
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse, SupportedResponse } from '@x402/core/types';
import { config } from './config.js';
import { one, pool, tx } from './db.js';
import { sha256, signId } from './crypto.js';
import { clean, compose } from './mime.js';
import { scoreMail } from './spam.js';
import { findRecipient, insertMessage } from './messages.js';
import { emailPriceUsd, ownReceiver, priceOptions, type OwnReceiver, type PriceOption } from './pricing.js';
import { getSettings, type Settings } from './settings.js';
import { decodeSigned, sameNetwork } from './algorand.js';
import { markX402Confirmed, markX402Failed } from './payments.js';
import { parseAddress } from './address.js';
import { log } from './log.js';

const email = z.string().max(254).refine((v) => parseAddress(v) !== null, 'is not a valid email address');
export const sendSchema = z.object({
  to: email,
  subject: z.string().trim().min(1).max(300),
  text: z.string().max(500_000).default(''),
  html: z.string().max(1_000_000).optional(),
  from_name: z.string().trim().max(100).default(''),
  reply_to: email,
}).refine((m) => m.text.trim() || m.html?.trim(), { message: 'needs text or html', path: ['text'] });
export type SendBody = z.infer<typeof sendSchema>;

/** Mail from the web form and from agents is written by us, so it leaves as our domain with Reply-To set. */
export function composeSubmission(m: SendBody, to: string): Promise<Buffer> {
  const sender = parseAddress(m.reply_to)!.address;
  return compose({
    from: { name: `${clean(m.from_name, 100) || sender} via ${config.siteName}`, address: `send@${config.domain}` },
    to, replyTo: sender, subject: clean(m.subject, 300), text: m.text || 'This message is in HTML format.', html: m.html,
  });
}
export const scoreSubmission = (m: SendBody) => scoreMail({
  subject: m.subject, text: m.text, html: m.html ?? '', fromAddr: parseAddress(m.reply_to)!.address,
  fromName: m.from_name, replyTo: '', attachments: [],
});

const facilitator = (s: Settings) => new HTTPFacilitatorClient({ url: s.facilitatorUrl, timeoutMs: 45_000 });
let supportedCache: { url: string; at: number; value: SupportedResponse } | null = null;
export async function supportedKinds(s: Settings): Promise<SupportedResponse> {
  if (supportedCache?.url === s.facilitatorUrl && Date.now() - supportedCache.at < 600_000) return supportedCache.value;
  const value = await facilitator(s).getSupported();
  supportedCache = { url: s.facilitatorUrl, at: Date.now(), value };
  return value;
}

/**
 * x402's Algorand "exact" scheme moves ASAs only, so native ALGO is left out here (agents can still pay ALGO
 * through a web invoice). Assets the facilitator cannot settle are left out as well.
 */
async function requirements(s: Settings, usd: number, own: OwnReceiver | null): Promise<{ req: PaymentRequirements; option: PriceOption }[]> {
  const options = (await priceOptions(pool, s, usd, own)).filter((o) => o.assetId !== '0');
  if (!options.length) return [];
  const { kinds } = await supportedKinds(s);
  return options.flatMap((option) => {
    const kind = kinds.find((k) => k.x402Version === 2 && k.scheme === 'exact' && sameNetwork(k.network, option.network));
    if (!kind) return [];
    return [{ option, req: {
      scheme: 'exact', network: option.network as PaymentRequirements['network'], asset: option.assetId,
      amount: String(option.amount), payTo: option.payTo, maxTimeoutSeconds: 120,
      // feePayer lets the facilitator sponsor the network fee, so agents need no ALGO.
      extra: { ...option.extra, ...(kind.extra?.feePayer ? { feePayer: kind.extra.feePayer } : {}) },
    } }];
  });
}

export interface Reply { status: number; headers?: Record<string, string>; body: object }

export async function handleX402Send(body: SendBody, paymentHeader: string | undefined, ip: string): Promise<Reply> {
  const s = await getSettings(pool);
  const to = await findRecipient(pool, body.to);
  if (!to) return { status: 404, body: { error: 'unknown_recipient', message: `No such mailbox. Only ${config.domain} addresses are served.` } };
  const spam = scoreSubmission(body);
  if (spam.score >= s.spamBlockScore) return { status: 422, body: { error: 'rejected_as_spam', reasons: spam.reasons } };

  const size = Buffer.byteLength(body.text) + Buffer.byteLength(body.html ?? '');
  // An agent always pays at least the global price, even when this user accepts email for free.
  const usd = emailPriceUsd(s, to, { size, spamScore: spam.score }) || s.priceUsd;
  const offers = await requirements(s, usd, ownReceiver(s, to));
  if (!offers.length) return { status: 503, body: { error: 'payments_not_configured', message: 'No x402 payment option is available right now.' } };

  const paymentRequired = (error: string): Reply => {
    const required: PaymentRequired = {
      x402Version: 2, error,
      resource: { url: `${config.publicUrl}/api/x402/send`, description: `Deliver one email to ${to.address}`, mimeType: 'application/json' },
      accepts: offers.map((o) => o.req),
    };
    return { status: 402, headers: { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(required) }, body: required };
  };
  if (!paymentHeader) return paymentRequired('PAYMENT-SIGNATURE header is required');

  let payload: PaymentPayload;
  try {
    payload = decodePaymentSignatureHeader(paymentHeader);
    if (payload.x402Version !== 2 || !payload.accepted || typeof payload.payload !== 'object') throw new Error('not an x402 v2 payload');
  } catch {
    return { status: 400, body: { error: 'malformed_payment', message: 'PAYMENT-SIGNATURE is not a valid x402 v2 payload.' } };
  }
  const a = payload.accepted;
  const offer = offers.find(({ req }) =>
    a.scheme === req.scheme && sameNetwork(a.network, req.network) && a.asset.toLowerCase() === req.asset.toLowerCase() && a.payTo === req.payTo);
  if (!offer || !/^\d{1,30}$/.test(a.amount)) return paymentRequired('The payment does not match an accepted option');
  // A market rate may move between the 402 and the paid request, so allow 3% on floating prices only.
  const minimum = offer.option.floating ? (BigInt(offer.req.amount) * 97n) / 100n : BigInt(offer.req.amount);
  if (BigInt(a.amount) < minimum) return paymentRequired('The amount is below the current price');
  const req: PaymentRequirements = { ...offer.req, amount: a.amount };

  const payloadHash = sha256(JSON.stringify(payload.payload));
  const contentHash = sha256(JSON.stringify([to.address, body.subject, body.text, body.html ?? '', body.from_name, body.reply_to]));
  const statusOf = (id: string) => ({ id, status_url: `${config.publicUrl}/api/public/pay/${signId('pay', id)}` });
  const earlier = await one(pool,
    `SELECT p.*, m.content_hash FROM payments p JOIN messages m ON m.id = p.message_id WHERE p.payload_hash = $1`, [payloadHash]);
  if (earlier) {
    // A retry after a lost response gets the same answer. The same payment with another email does not.
    if (!contentHash.equals(earlier.content_hash)) return { status: 409, body: { error: 'payment_already_used' } };
    if (earlier.status === 'failed') return paymentRequired(earlier.error ?? 'This payment failed');
    return { status: earlier.status === 'confirmed' ? 200 : 202, body: { status: earlier.status === 'confirmed' ? 'accepted' : 'settling', ...statusOf(earlier.message_id) } };
  }

  // Our own look at the signed transaction. It also gives the txid before settlement, which is what makes
  // recovery possible if the facilitator's answer never reaches us.
  let expected: ReturnType<typeof decodeSigned> | null = null;
  if (req.network.startsWith('algorand:')) {
    try {
      const { paymentGroup, paymentIndex } = payload.payload as { paymentGroup: string[]; paymentIndex: number };
      expected = decodeSigned(Buffer.from(paymentGroup[paymentIndex]!, 'base64'));
    } catch {
      return paymentRequired('The payment group cannot be read');
    }
    if (expected.receiver !== req.payTo || expected.assetId !== req.asset || expected.amount < BigInt(req.amount)) {
      return paymentRequired('The signed transfer does not match the payment requirements');
    }
  }

  const fac = facilitator(s);
  let payer = expected?.payer ?? null;
  try {
    const verified = await fac.verify(payload, req);
    if (!verified.isValid) return paymentRequired(verified.invalidMessage ?? verified.invalidReason ?? 'Payment verification failed');
    payer ??= verified.payer ?? null;
  } catch (err) {
    const reason = (err as { invalidReason?: string }).invalidReason;
    if (reason) return paymentRequired((err as { invalidMessage?: string }).invalidMessage ?? reason);
    log.error({ err }, 'facilitator verify failed');
    return { status: 503, headers: { 'Retry-After': '30' }, body: { error: 'facilitator_unavailable', message: 'Nothing was charged. Try again shortly.' } };
  }

  // Store the email and the payment before any money moves.
  const raw = await composeSubmission(body, to.address);
  const payment = await tx(async (c) => {
    const id = (await insertMessage(c, s, to, {
      source: 'x402', status: 'settling', holdReason: 'Payment is settling', envFrom: '', raw, clientIp: ip, spam, priceUsd: usd, contentHash,
      mail: { fromAddr: parseAddress(body.reply_to)!.address, fromName: clean(body.from_name, 100), subject: clean(body.subject, 300), messageId: null },
    }))!;
    return (await one(c,
      `INSERT INTO payments (message_id, method, status, network, asset_id, symbol, decimals, amount, amount_usd, payer, pay_to, txid, payload_hash, receipt)
       VALUES ($1,'x402','settling',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [id, req.network, req.asset, offer.option.symbol, offer.option.decimals, req.amount, offer.option.amountUsd, payer, req.payTo,
        expected?.txid ?? null, payloadHash, JSON.stringify({ lastValid: expected?.lastValid ?? null })]))!;
  }).catch((err: { code?: string }) => {
    if (err.code === '23505') return null;   // the same payment raced in on another request
    throw err;
  });
  if (!payment) return { status: 409, body: { error: 'payment_already_used' } };

  let settled: SettleResponse | null = null;
  let problem = '';
  try {
    settled = await fac.settle(payload, req);
    if (!settled.success) problem = settled.errorReason ?? 'settlement failed';
  } catch (err) {
    problem = (err as { errorReason?: string }).errorReason ?? (err as Error).message;
  }
  if (settled?.success) {
    const receipt = { facilitator: s.facilitatorUrl, settlement: settled };
    if (!payment.txid) await pool.query('UPDATE payments SET txid = $2 WHERE id = $1', [payment.id, settled.transaction]);
    await tx((c) => markX402Confirmed(c, { ...payment, txid: payment.txid ?? settled.transaction }, receipt, null));
    return {
      status: 200, headers: { 'PAYMENT-RESPONSE': encodePaymentResponseHeader(settled) },
      body: { status: 'accepted', ...statusOf(payment.message_id), transaction: settled.transaction },
    };
  }
  log.warn({ payment: payment.id, problem }, 'x402 settlement did not succeed');
  // These reasons mean the facilitator refused before sending anything to the chain.
  if (/^invalid_/.test(problem) && !/settlement_failed|confirmation_failed/.test(problem)) {
    await tx((c) => markX402Failed(c, payment, problem));
    return paymentRequired(problem);
  }
  // Otherwise the transfer may still confirm. The reconciler watches the chain and delivers if it does.
  return {
    status: 202,
    body: { status: 'settling', ...statusOf(payment.message_id), message: 'The payment outcome is not known yet. Do not pay again; check status_url.' },
  };
}
