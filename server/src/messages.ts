// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { z } from 'zod';
import { audit, count, one, rows, type Queryable } from './db.js';
import { config } from './config.js';
import { parseAddress, RESERVED } from './address.js';
import { emailPriceUsd, ownReceiver, priceOptions } from './pricing.js';
import { getSettings, type Settings } from './settings.js';
import { checkWhitelist } from './whitelist.js';
import { LOOP_HEADER, type AuthResult, type ParsedMail } from './mime.js';
import type { SpamResult } from './spam.js';

export interface Recipient {
  id: string; local_part: string; display_name: string; delivery_mode: 'local' | 'forward'; forward_to: string | null;
  require_payment: boolean; price_usd: string | null; can_send: boolean; bypass: boolean; address: string;
  pay_to_algorand: string | null; pay_assets: string[];
}

/** Finds the active user behind an address of our domain, through the account name, an alias, or user+tag. */
export async function findRecipient(q: Queryable, address: string): Promise<Recipient | null> {
  const a = parseAddress(address);
  if (!a || a.domain !== config.domain || RESERVED.has(a.local)) return null;
  const base = a.local.split('+')[0]!;
  const user = await one(q,
    `SELECT u.*, COALESCE(a.bypass_payment, false) AS bypass
       FROM users u LEFT JOIN aliases a ON a.user_id = u.id AND a.local_part = $1
      WHERE u.active AND (u.local_part = $1 OR a.local_part = $1) ORDER BY u.local_part = $1 DESC LIMIT 1`, [base]);
  return user ? ({ ...user, address: a.address } as unknown as Recipient) : null;
}

export interface NewMessage {
  source: 'smtp' | 'web' | 'x402' | 'internal'; status: 'held' | 'settling' | 'blocked';
  holdReason: string | null; envFrom: string; mail: Pick<ParsedMail, 'fromAddr' | 'fromName' | 'subject' | 'messageId'>;
  raw: Buffer; clientIp: string; queueId?: string | null; auth?: AuthResult; spam: SpamResult;
  priceUsd: number | null; autoreply?: string | null; contentHash?: Buffer;
}
/** Returns the new id, or null if Postfix delivered the same message before. */
export async function insertMessage(q: Queryable, s: Settings, to: Recipient, m: NewMessage): Promise<string | null> {
  const { headers: authHeaders = '', ...auth } = m.auth ?? ({} as Partial<AuthResult>);
  const row = await one(q,
    `INSERT INTO messages (user_id, source, status, hold_reason, rcpt_addr, env_from, from_addr, from_name, subject,
       header_msgid, size, client_ip, queue_id, auth_ok, auth, auth_headers, spam_score, spam_reasons, price_usd,
       autoreply, content_hash, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21, now() + make_interval(days => $22))
     ON CONFLICT (queue_id, user_id, rcpt_addr) WHERE queue_id IS NOT NULL DO NOTHING RETURNING id`,
    [to.id, m.source, m.status, m.holdReason, to.address, m.envFrom, m.mail.fromAddr, m.mail.fromName, m.mail.subject,
      m.mail.messageId, m.raw.length, m.clientIp, m.queueId ?? null, m.auth?.ok ?? false, JSON.stringify(auth), authHeaders,
      m.spam.score, JSON.stringify(m.spam.reasons), m.priceUsd, m.autoreply ?? null, m.contentHash ?? null, s.holdDays]);
  if (!row) return null;
  await q.query('INSERT INTO message_raw (message_id, raw) VALUES ($1, $2)', [row.id, m.raw]);
  return row.id as string;
}

export type ReleaseReason = 'paid' | 'whitelist' | 'exempt' | 'free' | 'manual';

/**
 * Delivers a waiting message: it is queued to the user's mailbox, or to their forwarding address.
 * The status check in the UPDATE makes this safe to call twice, for example from the watcher and the pay page.
 */
export async function releaseMessage(q: Queryable, id: string, reason: ReleaseReason): Promise<boolean> {
  const m = await one(q,
    `UPDATE messages m SET status = 'released', release_reason = $2, released_at = now(), expires_at = NULL
       FROM users u WHERE m.id = $1 AND u.id = m.user_id AND m.status IN ('held','settling','blocked','expired')
        AND EXISTS (SELECT 1 FROM message_raw r WHERE r.message_id = m.id)
     RETURNING m.*, u.delivery_mode, u.forward_to, u.local_part`, [id, reason]);
  if (!m) return false;
  await queueDelivery(q, m as any);
  await count(q, `released_${reason}`);
  if (reason === 'paid') await askWhitelist(q, m);
  return true;
}

/** One page of the lists at most. */
export const bulkIds = z.array(z.uuid()).min(1).max(50).transform((ids) => [...new Set(ids)].sort());

/**
 * Delivers or deletes several waiting messages. Some may have been paid, delivered or deleted since the list was
 * loaded; those are left alone. Returns the ids that were changed. With a user, only that user's messages count.
 */
export async function bulkWaiting(q: Queryable, ids: string[], action: 'release' | 'delete', userId: string | null): Promise<string[]> {
  // Locked in one order, so that two of these at once cannot block each other.
  const waiting = await rows(q,
    `SELECT id FROM messages WHERE id = ANY($1::uuid[]) AND ($2::uuid IS NULL OR user_id = $2) AND status IN ('held','blocked','expired')
      ORDER BY id FOR UPDATE`, [ids, userId]);
  const changed: string[] = [];
  for (const { id } of waiting) {
    if (action === 'release') {
      if (!(await releaseMessage(q, id, 'manual'))) continue;
    } else {
      await q.query(`UPDATE messages SET status = 'deleted' WHERE id = $1`, [id]);
    }
    changed.push(id);
  }
  return changed;
}

export async function queueDelivery(q: Queryable, m: { id: string; delivery_mode: string; forward_to: string | null; local_part: string }): Promise<void> {
  const forward = m.delivery_mode === 'forward';
  await q.query('INSERT INTO outbox (message_id, kind, rcpt) VALUES ($1, $2, $3)',
    [m.id, forward ? 'forward' : 'mailbox', forward ? m.forward_to : `${m.local_part}@${config.domain}`]);
}

/** After the first payment from an address, the recipient is asked once whether to whitelist it. */
async function askWhitelist(q: Queryable, m: Record<string, any>): Promise<void> {
  if (!m.from_addr || !(await getSettings(q)).whitelistPrompt) return;
  if ((await checkWhitelist(q, m.user_id, m.from_addr, true)).result !== 'none') return;
  const prompt = await one(q,
    'INSERT INTO whitelist_prompts (user_id, from_addr) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id', [m.user_id, m.from_addr]);
  if (prompt && m.delivery_mode === 'forward') {
    await q.query(`INSERT INTO outbox (message_id, kind, rcpt, data) VALUES ($1, 'whitelist_prompt', $2, $3)`,
      [m.id, m.forward_to, JSON.stringify({ promptId: prompt.id, fromAddr: m.from_addr, rcptAddr: m.rcpt_addr })]);
  }
}

/**
 * Whether a payment link may be mailed back. Answering forged or automated mail would make this server send
 * "backscatter" to innocent people, which gets servers blocklisted. Only a proven, human-looking sender qualifies.
 */
export async function autoreplyBlocker(
  q: Queryable, s: Settings, mail: ParsedMail, auth: AuthResult, envFrom: string,
): Promise<string | null> {
  if (!s.autoreplyEnabled) return 'disabled';
  if (!auth.ok) return 'sender not authenticated';
  if (!envFrom) return 'bounce message';
  const from = parseAddress(mail.fromAddr);
  if (!from || from.domain === config.domain) return 'no usable sender address';
  if (/^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounces?)([+-]|$)/.test(from.local)) return 'automated sender';
  const submitted = mail.header('auto-submitted').toLowerCase();
  if (submitted && !submitted.startsWith('no')) return 'automated message';
  if (mail.header('list-id') || mail.header('list-unsubscribe') || /bulk|list|junk/i.test(mail.header('precedence'))) return 'mailing list';
  const today = await one(q,
    `SELECT count(*)::int AS n FROM messages WHERE from_addr = $1 AND autoreply = 'sent' AND received_at > now() - interval '1 day'`,
    [from.address]);
  return today!.n >= s.autoreplyPerSenderPerDay ? 'daily limit for this sender' : null;
}

/** The rules for mail that arrived by SMTP. Runs in one transaction per recipient. */
export async function acceptInbound(
  q: Queryable, to: Recipient,
  m: { mail: ParsedMail; raw: Buffer; auth: AuthResult; spam: SpamResult; envFrom: string; clientIp: string; queueId: string | null },
): Promise<{ id: string | null; outcome: string }> {
  const s = await getSettings(q);
  const store = (status: 'held' | 'blocked', holdReason: string | null, priceUsd: number | null, autoreply?: string | null) =>
    insertMessage(q, s, to, { source: 'smtp', status, holdReason, priceUsd, autoreply: autoreply ?? null, ...m });
  const deliver = async (reason: ReleaseReason) => {
    const id = await store('held', null, null);
    if (id) await releaseMessage(q, id, reason);
    return { id, outcome: reason };
  };
  await count(q, 'received');

  if (m.mail.header(LOOP_HEADER).toLowerCase() === to.address) {
    await count(q, 'blocked');
    return { id: await store('blocked', 'Mail loop: the forwarding address sends mail back here', null), outcome: 'blocked' };
  }
  if (to.bypass || !to.require_payment) return deliver('exempt');
  const listed = await checkWhitelist(q, to.id, m.mail.fromAddr, m.auth.ok);
  if (listed.result === 'match') return deliver('whitelist');
  if (m.spam.score >= s.spamBlockScore) {
    await count(q, 'blocked');
    return { id: await store('blocked', 'Spam score', null), outcome: 'blocked' };
  }
  const price = emailPriceUsd(s, to, { size: m.raw.length, spamScore: m.spam.score });
  if (price === 0) return deliver('free');

  const payable = (await priceOptions(q, s, price, ownReceiver(s, to))).some((o) => o.network.startsWith('algorand:'));
  const blocker = payable ? await autoreplyBlocker(q, s, m.mail, m.auth, m.envFrom) : 'payments are not set up';
  const id = await store('held',
    listed.result === 'unverified' ? 'Whitelisted, but the sender could not be verified' : 'Payment required',
    price, blocker ?? 'sent');
  if (id) {
    await count(q, 'held');
    if (!blocker) {
      await q.query(`INSERT INTO outbox (message_id, kind, rcpt) VALUES ($1, 'autoreply', $2)`, [id, m.mail.fromAddr]);
    }
  }
  return { id, outcome: 'held' };
}

/** Periodic cleanup. Message records stay for the statistics; their content goes. */
export async function cleanup(q: Queryable): Promise<void> {
  const s = await getSettings(q);
  const expired = await rows(q,
    `UPDATE messages SET status = 'expired' WHERE status IN ('held','blocked') AND expires_at < now() RETURNING id`);
  if (expired.length) await audit(q, 'system', 'messages.expired', '', { count: expired.length });
  // Expired content is kept one more week, so a payment that arrives late can still release it.
  await q.query(
    `DELETE FROM message_raw r USING messages m, users u WHERE m.id = r.message_id AND u.id = m.user_id AND (
       m.status = 'deleted' OR (m.status = 'expired' AND m.expires_at < now() - interval '7 days') OR
       (m.status = 'released' AND m.released_at < now() - make_interval(days => $1)
          AND EXISTS (SELECT 1 FROM outbox o WHERE o.message_id = m.id AND o.kind IN ('forward','mailbox') AND o.status = 'sent')))`,
    [s.forwardedRetentionDays]);
  await q.query(
    `UPDATE sent_messages s SET raw = NULL WHERE raw IS NOT NULL AND created_at < now() - interval '1 day'
        AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.sent_id = s.id AND o.status = 'queued')`);
  await q.query(`DELETE FROM sent_messages WHERE created_at < now() - interval '90 days'`);
  await q.query('DELETE FROM sessions WHERE expires_at < now()');
  await q.query('DELETE FROM invites WHERE expires_at < now()');
}
