// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { audit, one, pool, rows, tx, type Queryable, type Row } from './db.js';
import { releaseMessage } from './messages.js';
import { ownReceiver, priceOptions } from './pricing.js';
import { algorandCaip2, getSettings, type Settings } from './settings.js';
import { FEE_NOTE_PREFIX, findInvoiceTransfers, indexerFor, lookupTransfer, messageIdFromFeeNote, messageIdFromNote, type Transfer } from './algorand.js';
import { SERVICE_FEE } from './service-fee.js';
import { log } from './log.js';

export interface Quote {
  id: string; message_id: string; network: string; asset_id: string; symbol: string; decimals: number;
  amount: string; amount_usd: string | null; pay_to: string;
}

/**
 * The Algorand amounts offered for a held message. Amounts once shown stay valid, so the price moving while
 * somebody pays by hand does no harm. Market-priced assets get a new quote after a day.
 */
export async function quotesFor(q: Queryable, s: Settings, message: { id: string; price_usd: string | null }): Promise<Quote[]> {
  const usd = message.price_usd === null ? s.priceUsd : Number(message.price_usd);
  const owner = await one(q, 'SELECT u.pay_to_algorand, u.pay_assets FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = $1', [message.id]);
  const options = (await priceOptions(q, s, usd, ownReceiver(s, owner as never))).filter((o) => o.network.startsWith('algorand:'));
  const quotes: Quote[] = [];
  for (const o of options) {
    const existing = await one<Quote>(q,
      `SELECT * FROM quotes WHERE message_id = $1 AND network = $2 AND asset_id = $3 AND pay_to = $4
         AND created_at > now() - interval '1 day' AND ($5 OR amount = $6) ORDER BY created_at DESC LIMIT 1`,
      [message.id, o.network, o.assetId, o.payTo, o.floating, String(o.amount)]);
    quotes.push(existing ?? (await one<Quote>(q,
      `INSERT INTO quotes (message_id, network, asset_id, symbol, decimals, amount, amount_usd, pay_to)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [message.id, o.network, o.assetId, o.symbol, o.decimals, String(o.amount), o.amountUsd, o.payTo]))!);
  }
  return quotes;
}

/** 'fee-due': the postage is paid, the service fee is not yet. 'postage-due': the other way round. */
export type Outcome = 'released' | 'partial' | 'surplus' | 'duplicate' | 'unmatched' | 'fee-due' | 'postage-due';

/** Whether the service fee for a message has arrived in full. */
export async function serviceFeePaid(q: Queryable, messageId: string): Promise<boolean> {
  return (await one(q, 'SELECT COALESCE(sum(amount), 0) >= $2::numeric AS paid FROM service_fees WHERE message_id = $1',
    [messageId, String(SERVICE_FEE.microAlgos)]))!.paid;
}
/** Whether confirmed on-chain payments in one asset cover the smallest quote in that asset. */
export async function postagePaid(q: Queryable, messageId: string): Promise<boolean> {
  return (await one(q,
    `SELECT EXISTS (SELECT 1 FROM payments p WHERE p.message_id = $1 AND p.method = 'onchain' AND p.status = 'confirmed'
       GROUP BY p.network, p.asset_id
       HAVING sum(p.amount) >= (SELECT min(q.amount) FROM quotes q WHERE q.message_id = $1 AND q.network = p.network AND q.asset_id = p.asset_id)) AS paid`,
    [messageId]))!.paid;
}

/**
 * Books a confirmed transfer and releases the message once it is covered. The note names the message; the
 * receiver and asset must match a quote we issued. The unique (network, txid) index means a transfer counts
 * once, however many paths report it: the pay page, a pasted txid or the watcher.
 */
export async function bookTransfer(network: string, t: Transfer, via: string): Promise<Outcome> {
  const feeFor = messageIdFromFeeNote(t.note);
  if (feeFor) return bookServiceFee(network, t, via, feeFor);
  const messageId = messageIdFromNote(t.note);
  if (!messageId || t.amount <= 0n) return 'unmatched';
  return tx(async (c) => {
    const message = await one(c, 'SELECT id, status FROM messages WHERE id = $1 FOR UPDATE', [messageId]);
    if (!message) return 'unmatched';
    const quote = await one<Quote>(c,
      `SELECT * FROM quotes WHERE message_id = $1 AND network = $2 AND asset_id = $3 AND pay_to = $4 ORDER BY amount LIMIT 1`,
      [messageId, network, t.assetId, t.receiver]);
    if (!quote) return 'unmatched';
    const payment = await one(c,
      `INSERT INTO payments (message_id, method, status, network, asset_id, symbol, decimals, amount, amount_usd, payer, pay_to,
         txid, confirmed_round, confirmed_at, receipt)
       VALUES ($1,'onchain','confirmed',$2,$3,$4,$5,$6, $7::numeric * $6::numeric / $8::numeric, $9,$10,$11,$12,now(),$13)
       ON CONFLICT DO NOTHING RETURNING id`,
      [messageId, network, t.assetId, quote.symbol, quote.decimals, String(t.amount), quote.amount_usd, quote.amount,
        t.payer, t.receiver, t.txid, t.round, JSON.stringify({ note: t.note, via })]);
    if (!payment) return 'duplicate';
    const paid = await one(c,
      `SELECT sum(amount) >= $4::numeric AS enough FROM payments
        WHERE message_id = $1 AND network = $2 AND asset_id = $3 AND status = 'confirmed'`,
      [messageId, network, t.assetId, quote.amount]);
    const outcome: Outcome = !paid!.enough ? 'partial' : !(await serviceFeePaid(c, messageId)) ? 'fee-due'
      : (await releaseMessage(c, messageId, 'paid')) ? 'released' : 'surplus';
    await audit(c, t.payer, `payment.${outcome}`, messageId, { txid: t.txid, symbol: quote.symbol, amount: String(t.amount), via });
    return outcome;
  });
}

/** Books the 0.1 ALGO service fee for a message, and releases the message if its postage is already paid. */
async function bookServiceFee(network: string, t: Transfer, via: string, messageId: string): Promise<Outcome> {
  if (t.receiver !== SERVICE_FEE.address || t.assetId !== '0' || t.amount <= 0n) return 'unmatched';
  return tx(async (c) => {
    // The fee account collects fees from every AlgoMail server; only this server's messages count here.
    const message = await one(c, 'SELECT id FROM messages WHERE id = $1 FOR UPDATE', [messageId]);
    if (!message || !(await one(c, 'SELECT 1 FROM quotes WHERE message_id = $1 LIMIT 1', [messageId]))) return 'unmatched';
    const fee = await one(c,
      `INSERT INTO service_fees (message_id, network, txid, payer, pay_to, amount, confirmed_round, via)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING id`,
      [messageId, network, t.txid, t.payer, t.receiver, String(t.amount), t.round, via]);
    if (!fee) return 'duplicate';
    const outcome: Outcome = !(await serviceFeePaid(c, messageId)) ? 'partial' : !(await postagePaid(c, messageId)) ? 'postage-due'
      : (await releaseMessage(c, messageId, 'paid')) ? 'released' : 'surplus';
    await audit(c, t.payer, `service_fee.${outcome}`, messageId, { txid: t.txid, amount: String(t.amount), via });
    return outcome;
  });
}

const getCursor = async (key: string): Promise<number | null> =>
  ((await one(pool, 'SELECT value FROM settings WHERE key = $1', [key]))?.value as number | undefined) ?? null;

/** Looks for payments made from any wallet, without the pay page being open. */
export async function watchPayments(): Promise<void> {
  const s = await getSettings(pool);
  const targets = await rows(pool,
    `SELECT DISTINCT q.network, q.pay_to FROM quotes q JOIN messages m ON m.id = q.message_id
      WHERE m.status = 'held' OR (m.status = 'expired' AND m.expires_at > now() - interval '7 days')`);
  for (const t of targets) {
    const indexer = indexerFor(s, t.network);
    if (!indexer) continue;
    const key = `cursor:${t.network}:${t.pay_to}`;
    const { transfers, round } = await findInvoiceTransfers(indexer, t.pay_to, await getCursor(key));
    for (const transfer of transfers) {
      const outcome = await bookTransfer(t.network, transfer, 'watcher');
      if (outcome !== 'duplicate') log.info({ txid: transfer.txid, outcome }, 'payment seen on chain');
    }
    // Overlap a little: public indexers sit behind load balancers and can lag behind each other.
    await pool.query(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = now()`,
      [key, JSON.stringify(Math.max(0, round - 20))]);
  }
  // Service fees paid from any wallet, on each network that has messages waiting.
  for (const network of new Set(targets.map((t) => t.network as string))) {
    const indexer = indexerFor(s, network);
    if (!indexer) continue;
    const key = `cursor:fee:${network}`;
    const { transfers, round } = await findInvoiceTransfers(indexer, SERVICE_FEE.address, await getCursor(key), FEE_NOTE_PREFIX);
    for (const transfer of transfers) {
      const outcome = await bookTransfer(network, transfer, 'watcher');
      if (outcome !== 'duplicate' && outcome !== 'unmatched') log.info({ txid: transfer.txid, outcome }, 'service fee seen on chain');
    }
    await pool.query(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = now()`,
      [key, JSON.stringify(Math.max(0, round - 20))]);
  }
}

export async function markX402Confirmed(q: Queryable, p: Row, receipt: object, round: number | null): Promise<void> {
  const updated = await one(q,
    `UPDATE payments SET status = 'confirmed', confirmed_at = now(), confirmed_round = COALESCE($3, confirmed_round),
       receipt = COALESCE(receipt, '{}') || $2 WHERE id = $1 AND status = 'settling' RETURNING id`,
    [p.id, JSON.stringify(receipt), round]);
  if (!updated) return;
  await releaseMessage(q, p.message_id, 'paid');
  await audit(q, p.payer ?? 'agent', 'payment.released', p.message_id, { txid: p.txid, symbol: p.symbol, amount: p.amount, via: 'x402' });
}
export async function markX402Failed(q: Queryable, p: Row, error: string): Promise<void> {
  await q.query(`UPDATE payments SET status = 'failed', error = $2 WHERE id = $1 AND status = 'settling'`, [p.id, error]);
  await q.query(`UPDATE messages SET status = 'deleted' WHERE id = $1 AND status = 'settling'`, [p.message_id]);
}

/**
 * Finishes x402 payments whose settlement answer never arrived (timeout, restart), and independently confirms
 * on chain the ones the facilitator reported as settled. A transaction is dead for certain only once the chain
 * has passed its last valid round, so until then nothing is declared failed.
 */
export async function reconcileX402(): Promise<void> {
  const s = await getSettings(pool);
  const open = await rows(pool,
    `SELECT * FROM payments WHERE method = 'x402' AND network LIKE 'algorand:%' AND txid IS NOT NULL
       AND ((status = 'settling' AND created_at < now() - interval '30 seconds')
         OR (status = 'confirmed' AND confirmed_round IS NULL AND created_at > now() - interval '1 day'
             AND created_at < now() - interval '15 seconds'))
     ORDER BY created_at LIMIT 50`);
  for (const p of open) {
    const indexer = indexerFor(s, p.network);
    if (!indexer) continue;
    const { transfer, round } = await lookupTransfer(indexer, p.txid);
    if (transfer) {
      const valid = transfer.receiver === p.pay_to && transfer.assetId === p.asset_id && transfer.amount >= BigInt(p.amount);
      if (!valid) {
        await pool.query(`UPDATE payments SET error = 'On-chain transfer does not match' WHERE id = $1`, [p.id]);
        log.error({ payment: p.id, txid: p.txid }, 'x402 transfer does not match the requirements');
      } else if (p.status === 'settling') await tx((c) => markX402Confirmed(c, p, { reconciled: true }, transfer.round));
      else await pool.query('UPDATE payments SET confirmed_round = $2 WHERE id = $1', [p.id, transfer.round]);
    } else if (p.status === 'settling' && round > Number(p.receipt?.lastValid ?? Infinity) + 20) {
      await tx((c) => markX402Failed(c, p, 'The transaction expired without being confirmed'));
    }
  }
}

/** Handles a txid pasted by a payer. */
export async function bookByTxid(s: Settings, txid: string, messageId: string): Promise<Outcome | 'not-found'> {
  const network = algorandCaip2(s);
  const { transfer } = await lookupTransfer(indexerFor(s, network)!, txid);
  if (!transfer) return 'not-found';
  return messageIdFromNote(transfer.note) === messageId || messageIdFromFeeNote(transfer.note) === messageId
    ? bookTransfer(network, transfer, 'txid') : 'unmatched';
}
