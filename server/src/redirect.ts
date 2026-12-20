// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { config } from './config.js';
import { one, tx } from './db.js';
import { parseAddress } from './address.js';
import { readSignedId } from './crypto.js';
import { firstHeader } from './mime.js';
import { findRecipient } from './messages.js';
import { getSettings } from './settings.js';
import { log } from './log.js';

/** Put on every copy that goes into a mailbox: which stored message it is, signed. */
export const REF_HEADER = 'X-AlgoMail-Ref';
/** Deliveries of one message in all, including the first. Stops a chain of rules that pass it around. */
const MAX_DELIVERIES = 20;

const fail = (code: number, message: string): Error => Object.assign(new Error(message), { responseCode: code });

/**
 * A redirect that a user's filter rule asked for. Dovecot runs the rules (Sieve) and sends the message, as it lies in
 * the mailbox, to the mailer. Of that copy only two header fields count: our reference, which names the stored
 * original, and Dovecot's X-Sieve-Redirected-From, which names the mailbox whose rule fired. The copy that goes out is
 * built from the stored original, so it gets what all forwarded mail gets: our envelope sender, so bounces come back,
 * an ARC seal, and a new From where the sender's DMARC policy needs it (outbox.ts, mime.ts buildForward).
 *
 * Returns the number of deliveries queued.
 */
export async function queueRedirect(raw: Buffer, rcpts: string[]): Promise<number> {
  const id = readSignedId('ref', firstHeader(raw, REF_HEADER));
  const via = parseAddress(firstHeader(raw, 'x-sieve-redirected-from').replace(/^<|>$/g, ''));
  if (!id || !via || via.domain !== config.domain) throw fail(550, '5.7.1 Only mail that this server delivered can be forwarded');

  return tx(async (c) => {
    const user = await findRecipient(c, via.address);
    if (!user) throw fail(550, '5.7.1 Unknown mailbox');
    // One at a time per user, so that parallel deliveries cannot slip past the daily limit.
    await c.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [user.id]);
    const own = `${user.local_part}@${config.domain}`;
    // The mailbox whose rule fired must have received this very message from us.
    const delivered = await one(c,
      `SELECT 1 FROM outbox o JOIN message_raw r ON r.message_id = o.message_id
        WHERE o.message_id = $1 AND o.kind = 'mailbox' AND o.rcpt = $2 LIMIT 1`, [id, own]);
    if (!delivered) throw fail(550, '5.7.1 This message was not delivered to this mailbox, or it is no longer stored');

    const s = await getSettings(c);
    let queued = 0;
    for (const address of rcpts) {
      const a = parseAddress(address);
      if (!a) throw fail(553, '5.1.3 The forwarding address is not valid');
      let target: { kind: 'mailbox' | 'forward'; rcpt: string };
      if (a.domain === config.domain) {
        const to = await findRecipient(c, a.address);
        if (!to) throw fail(550, `5.1.1 There is no mailbox ${a.address}`);
        target = to.delivery_mode === 'forward' && to.forward_to
          ? { kind: 'forward', rcpt: to.forward_to }
          : { kind: 'mailbox', rcpt: `${to.local_part}@${config.domain}` };
      } else {
        // Forwarding outside is sending, so it needs the same right and counts against the same daily limit.
        if (!user.can_send) throw fail(550, '5.7.1 This account may not send mail outside');
        target = { kind: 'forward', rcpt: a.address };
      }
      // Every address gets a message once. That also ends loops between the rules of several users.
      const before = (await one(c,
        `SELECT count(*)::int AS n, count(*) FILTER (WHERE rcpt = $2)::int AS same FROM outbox
          WHERE message_id = $1 AND kind IN ('mailbox','forward')`, [id, target.rcpt]))!;
      if (before.same) continue;
      if (before.n >= MAX_DELIVERIES) throw fail(550, '5.7.1 This message was passed on too often');
      if (target.kind === 'forward') {
        const today = (await one(c,
          `SELECT (SELECT COALESCE(sum(recipients), 0) FROM sent_messages WHERE user_id = $1 AND created_at > now() - interval '1 day') +
                  (SELECT count(*) FROM outbox WHERE kind = 'forward' AND data->>'by' = $2 AND created_at > now() - interval '1 day') AS n`,
          [user.id, String(user.id)]))!;
        if (Number(today.n) >= s.sendPerUserPerDay) throw fail(452, `4.7.1 The limit of ${s.sendPerUserPerDay} recipients per day is reached`);
      }
      await c.query('INSERT INTO outbox (message_id, kind, rcpt, data) VALUES ($1, $2, $3, $4)',
        [id, target.kind, target.rcpt, JSON.stringify({ via: own, by: user.id, rule: true })]);
      queued++;
      log.info({ message: id, user: user.local_part, kind: target.kind }, 'filter rule passed mail on');
    }
    return queued;
  });
}
