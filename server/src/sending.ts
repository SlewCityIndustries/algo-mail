// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { count, one, pool, tx, type Queryable } from './db.js';
import { config } from './config.js';
import { compose, parseMail, prepareOutgoing } from './mime.js';
import { findRecipient, insertMessage, releaseMessage, type Recipient } from './messages.js';
import { getSettings } from './settings.js';
import { addWhitelist, checkWhitelist } from './whitelist.js';
import { parseAddress } from './address.js';
import { log } from './log.js';

export class SendError extends Error {
  constructor(readonly responseCode: number, message: string) { super(message); }
}
const NO_SPAM = { score: 0, reasons: [] };
const VERIFIED = { ok: true, dkimAligned: true, policy: 'none', spf: 'none', dkim: 'none', dmarc: 'none', tempError: false, headers: '' };

/**
 * Takes a message from a signed-in user. Postfix has checked the password, and the policy service has checked
 * that the envelope sender belongs to that login (policy.ts), so the envelope sender tells us who the user is.
 * The From header is what people see, so it must belong to the same user. Otherwise one user could pose as another.
 */
export async function submitMail(raw: Buffer, envFrom: string, envTo: string[]): Promise<string> {
  const sender = await findRecipient(pool, envFrom);
  if (!sender?.can_send) throw new SendError(550, '5.7.1 This account may not send mail');
  const mail = await parseMail(raw);
  const author = mail.fromAddr ? await findRecipient(pool, mail.fromAddr) : null;
  const clean = prepareOutgoing(raw);
  if (!clean || author?.id !== sender.id) throw new SendError(550, `5.7.1 The From address must be one of your own addresses, such as ${sender.local_part}@${config.domain}`);

  const recipients = [...new Set(envTo.map((a) => parseAddress(a)?.address ?? ''))];
  if (!recipients.length || recipients.includes('')) throw new SendError(553, '5.1.3 A recipient address is not valid');
  const automatic = !/^(no\b|$)/i.test(mail.header('auto-submitted'));

  return tx(async (c) => {
    // One at a time per user, so that parallel connections cannot slip past the daily limit.
    await c.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [sender.id]);
    const s = await getSettings(c);
    const today = await one(c, `SELECT COALESCE(sum(recipients), 0)::int AS n FROM sent_messages WHERE user_id = $1 AND created_at > now() - interval '1 day'`, [sender.id]);
    if (today!.n + recipients.length > s.sendPerUserPerDay) throw new SendError(452, `4.7.1 You reached the limit of ${s.sendPerUserPerDay} recipients per day. Try again later`);

    const sent = (await one(c,
      `INSERT INTO sent_messages (user_id, from_addr, subject, header_msgid, size, recipients, raw) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [sender.id, mail.fromAddr, mail.subject, mail.messageId, clean.length, recipients.length, clean]))!;
    for (const address of recipients) {
      if (address.endsWith(`@${config.domain}`)) {
        const to = await findRecipient(c, address);
        if (!to) throw new SendError(550, `5.1.1 There is no mailbox ${address}`);
        // Users of this server never pay each other.
        await deliverInternal(c, to, clean, mail);
        continue;
      }
      await c.query(`INSERT INTO outbox (sent_id, kind, rcpt) VALUES ($1, 'send', $2)`, [sent.id, address]);
      // Whoever you write to may answer for free. Not for automatic replies, or a spammer could use an
      // out-of-office message to get onto the list.
      if (s.whitelistRecipients && !automatic && (await checkWhitelist(c, sender.id, address, true)).result === 'none') {
        await addWhitelist(c, { userId: sender.id, pattern: address, note: 'You wrote to them' });
      }
    }
    await count(c, 'sent');
    log.info({ id: sent.id, user: sender.local_part, recipients: recipients.length }, 'mail submitted');
    return sent.id as string;
  });
}

/** Puts mail from this server or one of its users straight into a mailbox, without payment. */
export async function deliverInternal(q: Queryable, to: Recipient, raw: Buffer, mail: Parameters<typeof insertMessage>[3]['mail']): Promise<void> {
  const id = await insertMessage(q, await getSettings(q), to, {
    source: 'internal', status: 'held', holdReason: null, envFrom: mail.fromAddr, mail, raw, clientIp: '', auth: VERIFIED, spam: NO_SPAM, priceUsd: null,
  });
  if (id) await releaseMessage(q, id, 'exempt');
}

/** Tells a user that their email did not arrive, or is late. It goes into their mailbox like any other mail. */
export async function notifySender(sentId: string, rcpt: string, reason: string, delayed = false): Promise<void> {
  const m = await one(pool,
    `SELECT s.subject, s.header_msgid, s.created_at, u.local_part FROM sent_messages s JOIN users u ON u.id = s.user_id WHERE s.id = $1`, [sentId]);
  const to = m && await findRecipient(pool, `${m.local_part}@${config.domain}`);
  if (!to) return;
  const subject = delayed ? `Delayed: ${m.subject}` : `Not delivered: ${m.subject}`;
  const from = { name: config.siteName, address: `mailer-daemon@${config.domain}` };
  const raw = await compose({
    from, to: to.address, subject, ...(m.header_msgid ? { inReplyTo: m.header_msgid } : {}), headers: { 'Auto-Submitted': 'auto-replied' },
    text: `${delayed
      ? `Your email to ${rcpt} has not been delivered yet. The server keeps trying for 5 days. You do not need to send it again.`
      : `Your email to ${rcpt} could not be delivered.`}

Subject: ${m.subject}
Sent: ${(m.created_at as Date).toUTCString()}

The other server said:
${reason}
`,
  });
  await tx((c) => deliverInternal(c, to, raw, { fromAddr: from.address, fromName: from.name, subject, messageId: null }));
}
