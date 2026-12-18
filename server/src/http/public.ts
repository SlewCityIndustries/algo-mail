// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import algosdk from 'algosdk';
import { z } from 'zod';
import { HttpError, must } from './app.js';
import { config } from '../config.js';
import { audit, one, pool, rows, tx } from '../db.js';
import { readSignedId, signId } from '../crypto.js';
import { parseAddress } from '../address.js';
import { clean } from '../mime.js';
import { findRecipient, insertMessage } from '../messages.js';
import { emailPriceUsd, formatAtomic, ownReceiver, priceOptions } from '../pricing.js';
import { algorandCaip2, getSettings, NETWORKS } from '../settings.js';
import { composeSubmission, handleX402Send, scoreSubmission, sendSchema } from '../x402.js';
import { bookByTxid, bookTransfer, postagePaid, quotesFor, serviceFeePaid, type Outcome } from '../payments.js';
import { broadcast, buildPayments, decodeSigned, feeNote, invoiceNote, sameNetwork, type PaymentPart } from '../algorand.js';
import { SERVICE_FEE, serviceFeeInfo } from '../service-fee.js';
import { addWhitelist } from '../whitelist.js';
import { log } from '../log.js';

const limit = (max: number, timeWindow: string) => ({ config: { rateLimit: { max, timeWindow } } });

export async function publicRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/public/info', async () => {
    const s = await getSettings(pool);
    const options = await priceOptions(pool, s, s.priceUsd);
    return {
      domain: config.domain, siteName: config.siteName, serviceFee: serviceFeeInfo(), priceUsd: s.priceUsd, holdDays: s.holdDays, network: s.algorandNetwork,
      options: options.map((o) => ({
        symbol: o.symbol, amount: formatAtomic(o.amount, o.decimals), network: o.network, assetId: o.assetId, x402: o.assetId !== '0',
      })),
    };
  });

  // ---- Agents ---------------------------------------------------------------------------------------------
  app.post('/api/x402/send', limit(60, '1 minute'), async (req, reply) => {
    const header = req.headers['payment-signature'];
    const r = await handleX402Send(sendSchema.parse(req.body), Array.isArray(header) ? header[0] : header, req.ip);
    return reply.code(r.status).headers(r.headers ?? {}).send(r.body);
  });

  // ---- People: web form -----------------------------------------------------------------------------------
  app.post('/api/public/send', limit(10, '10 minutes'), async (req) => {
    const body = sendSchema.parse(req.body);
    // A field people cannot see. Simple bots fill it in; they get a normal-looking refusal.
    if ((req.body as { website?: string }).website) throw new HttpError(422, 'This message was refused');
    const s = await getSettings(pool);
    const to = await findRecipient(pool, body.to);
    if (!to) throw new HttpError(404, `There is no mailbox ${body.to}`);
    const spam = scoreSubmission(body);
    if (spam.score >= s.spamBlockScore) throw new HttpError(422, 'This message looks like spam and was refused');
    // The address typed into a form proves nothing, so the whitelist does not apply here: the form always costs.
    const size = Buffer.byteLength(body.text) + Buffer.byteLength(body.html ?? '');
    const usd = emailPriceUsd(s, to, { size, spamScore: spam.score }) || s.priceUsd;
    if (!(await priceOptions(pool, s, usd, ownReceiver(s, to))).some((o) => o.network.startsWith('algorand:'))) {
      throw new HttpError(503, 'Payments are not set up yet, so messages cannot be sent');
    }
    const raw = await composeSubmission(body, to.address);
    const id = await tx((c) => insertMessage(c, s, to, {
      source: 'web', status: 'held', holdReason: 'Payment required', envFrom: '', raw, clientIp: req.ip, spam, priceUsd: usd,
      mail: { fromAddr: parseAddress(body.reply_to)!.address, fromName: clean(body.from_name, 100), subject: clean(body.subject, 300), messageId: null },
    }));
    return { token: signId('pay', id!) };
  });

  // ---- Payment page ---------------------------------------------------------------------------------------
  const payMessage = async (req: FastifyRequest) => {
    const id = must(readSignedId('pay', z.object({ token: z.string().max(100) }).parse(req.params).token), 'This payment link is not valid');
    return must(await one(pool, 'SELECT * FROM messages WHERE id = $1', [id]), 'This message no longer exists');
  };

  app.get('/api/public/pay/:token', async (req) => {
    const m = await payMessage(req);
    const s = await getSettings(pool);
    const payments = await rows(pool,
      `SELECT txid, status, symbol, amount, decimals, network, created_at FROM payments WHERE message_id = $1
       UNION ALL
       SELECT txid, 'confirmed', 'ALGO service fee', amount, 6, network, created_at FROM service_fees WHERE message_id = $1
       ORDER BY created_at`, [m.id]);
    const quotes = m.status === 'held' ? await quotesFor(pool, s, { id: m.id, price_usd: m.price_usd }) : [];
    const delivery = await one(pool, `SELECT status FROM outbox WHERE message_id = $1 AND kind = 'forward' ORDER BY created_at DESC LIMIT 1`, [m.id]);
    // 'blocked' and 'deleted' are the recipient's business; the sender only learns that it is not payable.
    const status = ['blocked', 'deleted'].includes(m.status) ? 'unavailable' : m.status;
    return {
      status, delivery: m.status !== 'released' ? null : !delivery ? 'delivered' : delivery.status === 'sent' ? 'delivered' : delivery.status,
      to: m.rcpt_addr, from: m.from_addr, subject: m.subject, receivedAt: m.received_at, expiresAt: m.expires_at,
      network: s.algorandNetwork, note: invoiceNote(m.id),
      serviceFee: { ...serviceFeeInfo(), note: feeNote(m.id), paid: await serviceFeePaid(pool, m.id) },
      postagePaid: await postagePaid(pool, m.id),
      options: quotes.map((q) => ({ id: q.id, symbol: q.symbol, assetId: q.asset_id, amount: q.amount, display: formatAtomic(q.amount, q.decimals), payTo: q.pay_to })),
      payments: payments.map((p) => ({
        txid: p.txid, status: p.status, display: `${formatAtomic(p.amount, p.decimals)} ${p.symbol}`, at: p.created_at,
        url: Object.values(NETWORKS).filter((n) => p.txid && n.caip2 === p.network).map((n) => n.explorer + p.txid)[0] ?? null,
      })),
    };
  });

  const quoteFor = async (messageId: string, quoteId: string) =>
    must(await one(pool, 'SELECT * FROM quotes WHERE id = $1 AND message_id = $2', [quoteId, messageId]), 'That payment option is no longer offered');

  /** What Pera still has to pay for a message: the postage in the chosen asset and the service fee, unless already paid. */
  const partsDue = async (messageId: string, q: Record<string, any>): Promise<PaymentPart[]> => [
    ...(await postagePaid(pool, messageId)) ? [] : [{ receiver: q.pay_to, assetId: q.asset_id, amount: BigInt(q.amount), note: invoiceNote(messageId) }],
    ...(await serviceFeePaid(pool, messageId)) ? [] : [{ receiver: SERVICE_FEE.address, assetId: '0', amount: SERVICE_FEE.microAlgos, note: feeNote(messageId) }],
  ];

  /** Unsigned transactions for Pera. Building them here keeps node access and amounts out of the browser. */
  app.post('/api/public/pay/:token/build', limit(20, '1 minute'), async (req) => {
    const m = await payMessage(req);
    if (m.status !== 'held') throw new HttpError(409, 'This message is not waiting for a payment');
    const b = z.object({ optionId: z.uuid(), sender: z.string().refine((a) => algosdk.isValidAddress(a), 'is not an Algorand address') }).parse(req.body);
    const q = await quoteFor(m.id, b.optionId);
    const parts = await partsDue(m.id, q);
    if (!parts.length) throw new HttpError(409, 'This message is already paid for');
    try {
      return await buildPayments(await getSettings(pool), b.sender, parts);
    } catch (err) {
      log.error({ err }, 'could not build a payment');
      throw new HttpError(502, 'The Algorand node did not answer. Try again in a moment');
    }
  });

  app.post('/api/public/pay/:token/submit', limit(10, '1 minute'), async (req) => {
    const m = await payMessage(req);
    const b = z.object({ optionId: z.uuid(), signed: z.array(z.string().max(20_000)).min(1).max(2) }).parse(req.body);
    const q = await quoteFor(m.id, b.optionId);
    const s = await getSettings(pool);
    const blobs = b.signed.map((x) => Buffer.from(x, 'base64'));
    let txns;
    try { txns = blobs.map((x) => decodeSigned(x)); } catch { throw new HttpError(400, 'The signed transaction cannot be read'); }
    // Relay only exactly what is still due, as built above; this endpoint is no general-purpose broadcaster.
    const due = await partsDue(m.id, q);
    const matches = (t: (typeof txns)[number], p: PaymentPart) =>
      t.receiver === p.receiver && t.assetId === p.assetId && t.amount >= p.amount && t.note === p.note;
    if (txns.length !== due.length || !due.every((p, i) => matches(txns[i]!, p))
      || txns.some((t) => !sameNetwork(t.network, algorandCaip2(s)) || t.payer !== txns[0]!.payer)
      || (txns.length > 1 && (!txns[0]!.group || txns.some((t) => t.group !== txns[0]!.group)))) {
      throw new HttpError(400, 'The signed transactions are not the requested payment');
    }
    let round: number;
    try {
      round = await broadcast(s, blobs, txns[0]!.txid);
    } catch (err) {
      const text = String((err as Error).message);
      req.log.warn({ txid: txns[0]!.txid, text }, 'broadcast failed');
      if (/overspend|underflow|below min|balance/i.test(text)) {
        throw new HttpError(402, `Your account does not hold enough ${q.symbol === 'ALGO' ? 'ALGO' : `${q.symbol} or ALGO`}, including the 0.1 ALGO service fee and the network fee`);
      }
      if (/must optin|missing from/i.test(text)) throw new HttpError(402, `Your account has not opted in to ${q.symbol}`);
      if (/group/i.test(text)) throw new HttpError(400, 'The wallet changed the transactions while signing, so the network refused them. Nothing was charged. Please pay from another wallet below');
      // It may still confirm. The watcher will book it, and the page keeps polling.
      return { outcome: 'pending', txid: txns[0]!.txid };
    }
    // The service fee first, so that booking the postage releases the message.
    let outcome: Outcome = 'unmatched';
    for (const t of [...txns].sort((x, y) => Number(y.receiver === SERVICE_FEE.address) - Number(x.receiver === SERVICE_FEE.address))) {
      outcome = await bookTransfer(q.network, { ...t, round }, 'pay page');
    }
    return { outcome, txid: txns[0]!.txid };
  });

  app.post('/api/public/pay/:token/check', limit(10, '1 minute'), async (req) => {
    const m = await payMessage(req);
    const { txid } = z.object({ txid: z.string().trim().regex(/^[A-Z2-7]{52}$/, 'is not an Algorand transaction id') }).parse(req.body);
    return { outcome: await bookByTxid(await getSettings(pool), txid, m.id) };
  });

  // ---- "Whitelist this sender?" link ----------------------------------------------------------------------
  const prompt = async (req: FastifyRequest) => {
    const id = must(readSignedId('whitelist', z.object({ token: z.string().max(100) }).parse(req.params).token), 'This link is not valid');
    return must(await one(pool,
      'SELECT p.*, u.local_part FROM whitelist_prompts p JOIN users u ON u.id = p.user_id WHERE p.id = $1', [id]), 'This link is not valid');
  };
  app.get('/api/public/whitelist/:token', async (req) => {
    const p = await prompt(req);
    return { fromAddr: p.from_addr, mailbox: `${p.local_part}@${config.domain}`, answer: p.answer };
  });
  // A POST behind buttons, because mail scanners open every link and would otherwise answer for the user.
  app.post('/api/public/whitelist/:token', limit(20, '1 minute'), async (req) => {
    const p = await prompt(req);
    const { answer } = z.object({ answer: z.enum(['yes', 'no']) }).parse(req.body);
    await answerPrompt(p, answer, p.local_part, req.ip);
    return { answer };
  });
}

export async function answerPrompt(p: Record<string, any>, answer: 'yes' | 'no', who: string, ip: string): Promise<void> {
  await tx(async (c) => {
    const changed = await one(c, 'UPDATE whitelist_prompts SET answer = $2 WHERE id = $1 AND answer IS NULL RETURNING id', [p.id, answer]);
    if (!changed) return;
    if (answer === 'yes') await addWhitelist(c, { userId: p.user_id, pattern: p.from_addr, note: 'Added after a payment' });
    await audit(c, who, `whitelist.prompt_${answer}`, p.from_addr, {}, ip);
  });
}
