// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { createTransport } from 'nodemailer';
import { config } from './config.js';
import { audit, one, pool, rows, type Row } from './db.js';
import { bounceAddress, signId } from './crypto.js';
import { REF_HEADER } from './redirect.js';
import { buildForward, compose, signDkim, type Dkim } from './mime.js';
import { autoreplyMail, invitationMail, invitePage, whitelistPromptMail } from './templates.js';
import { quotesFor } from './payments.js';
import { notifySender } from './sending.js';
import { getSettings } from './settings.js';
import { log } from './log.js';
import { notifyNewMail } from './push.js';

const postfix = createTransport({
  host: config.postfix.host, port: config.postfix.port, secure: false, ignoreTLS: true, name: 'mailer',
  connectionTimeout: 10_000, socketTimeout: 120_000,
});

/** Puts mail into the users' own mailboxes. */
const dovecot = createTransport({
  host: config.dovecot.host, port: config.dovecot.port, lmtp: true, secure: false, ignoreTLS: true, name: 'mailer',
  connectionTimeout: 10_000, socketTimeout: 120_000,
});

/** Minutes to wait after each failed attempt to reach Postfix. Postfix itself retries remote servers for 5 days. */
const BACKOFF = [1, 2, 5, 15, 30, 60, 120, 240, 480];

async function build(job: Row, dkim: Dkim): Promise<{ raw: Buffer; envFrom: string } | null> {
  const payments = { name: config.siteName, address: `payments@${config.domain}` };
  if (job.kind === 'invite') {
    const mail = invitePage(job.data);
    return { raw: await signDkim(await compose({ from: payments, to: job.rcpt, ...mail }), dkim), envFrom: bounceAddress(job.id) };
  }
  if (job.kind === 'invitation') {
    // Answers go to the person who invited, not to a machine.
    const mail = { ...invitationMail(job.data), replyTo: job.data.inviterAddress };
    return { raw: await signDkim(await compose({ from: { name: config.siteName, address: `noreply@${config.domain}` }, to: job.rcpt, ...mail }), dkim), envFrom: bounceAddress(job.id) };
  }
  if (job.kind === 'send') {
    const sent = await one(pool, 'SELECT raw FROM sent_messages WHERE id = $1', [job.sent_id]);
    return sent?.raw ? { raw: await signDkim(sent.raw, dkim), envFrom: bounceAddress(job.id) } : null;
  }
  const m = await one(pool, 'SELECT m.*, r.raw FROM messages m LEFT JOIN message_raw r ON r.message_id = m.id WHERE m.id = $1', [job.message_id]);
  if (!m) return null;

  if (job.kind === 'mailbox') {
    // Nothing is rewritten here: the mailbox gets the original, with what we found out about the sender on top.
    // The reference lets a filter rule in Dovecot have this message forwarded (redirect.ts).
    const head = `${REF_HEADER}: ${signId('ref', m.id)}\r\nX-AlgoMail-Status: ${m.release_reason}\r\n${m.auth_headers}`;
    return m.raw ? { raw: Buffer.concat([Buffer.from(head), m.raw]), envFrom: m.env_from } : null;
  }
  if (job.kind === 'forward') {
    if (!m.raw) return null;
    const raw = await buildForward(m.raw, {
      source: m.source, status: m.release_reason, rcptAddr: m.rcpt_addr, fromAddr: m.from_addr, fromName: m.from_name,
      authHeaders: m.auth_headers, dkimAligned: !!m.auth.dkimAligned, policy: m.auth.policy ?? 'none',
    }, dkim);
    // Our own envelope sender makes SPF pass at the next hop and brings delivery failures back to us.
    return { raw, envFrom: bounceAddress(job.id) };
  }
  if (job.kind === 'whitelist_prompt') {
    const mail = whitelistPromptMail({ ...(job.data as { fromAddr: string; rcptAddr: string }), link: `${config.publicUrl}/w/${signId('whitelist', job.data.promptId)}` });
    return { raw: await signDkim(await compose({ from: payments, to: job.rcpt, ...mail }), dkim), envFrom: bounceAddress(job.id) };
  }
  if (m.status !== 'held') return null;   // paid or whitelisted before the reply went out
  const s = await getSettings(pool);
  const quotes = await quotesFor(pool, s, { id: m.id, price_usd: m.price_usd });
  if (!quotes.length) return null;
  const mail = autoreplyMail({
    rcptAddr: m.rcpt_addr, subject: m.subject, quotes, holdDays: s.holdDays, link: `${config.publicUrl}/pay/${signId('pay', m.id)}`,
  });
  const raw = await compose({
    from: payments, to: job.rcpt, ...mail, inReplyTo: m.header_msgid ?? undefined,
    headers: { 'Auto-Submitted': 'auto-replied', 'X-Auto-Response-Suppress': 'All', Precedence: 'bulk' },
  });
  // Not the empty envelope sender: relays such as Amazon SES refuse it. Mail to the bounce address is only recorded, so no loops.
  return { raw: await signDkim(raw, dkim), envFrom: bounceAddress(job.id) };
}

/** Hands due messages to Postfix or Dovecot. SKIP LOCKED keeps a second worker, if there ever is one, off the same rows. */
export async function runOutbox(dkim: Dkim): Promise<number> {
  const jobs = await rows(pool,
    `UPDATE outbox SET attempts = attempts + 1, next_attempt_at = now() + interval '10 minutes' WHERE id IN (
       SELECT id FROM outbox WHERE status = 'queued' AND next_attempt_at <= now() ORDER BY next_attempt_at LIMIT 10 FOR UPDATE SKIP LOCKED)
     RETURNING *`);
  for (const job of jobs) {
    try {
      const mail = await build(job, dkim);
      if (!mail) {
        await pool.query(`UPDATE outbox SET status = 'failed', last_error = 'No longer needed, or the content is gone' WHERE id = $1`, [job.id]);
        continue;
      }
      await (job.kind === 'mailbox' ? dovecot : postfix).sendMail({ envelope: { from: mail.envFrom, to: [job.rcpt] }, raw: mail.raw });
      await pool.query(`UPDATE outbox SET status = 'sent', sent_at = now(), last_error = NULL WHERE id = $1`, [job.id]);
      log.info({ job: job.id, kind: job.kind, message: job.message_id }, 'handed over');
      // Not awaited: a slow push service must not hold up the queue.
      if (job.kind === 'mailbox' && job.message_id) void notifyNewMail(job.message_id, job.rcpt);
    } catch (err) {
      const code = (err as { responseCode?: number }).responseCode ?? 0;
      // Our own mailbox server comes back sooner or later, so never give up on it.
      const wait = BACKOFF[job.attempts - 1] ?? (job.kind === 'mailbox' ? 480 : undefined);
      const giveUp = code >= 500 || wait === undefined;
      const text = String((err as Error).message).slice(0, 500);
      await pool.query(
        `UPDATE outbox SET status = $2, last_error = $3, next_attempt_at = now() + make_interval(mins => $4) WHERE id = $1`,
        [job.id, giveUp ? 'failed' : 'queued', text, wait ?? 0]);
      if (giveUp && job.sent_id) await notifySender(job.sent_id, job.rcpt, text);
      if (giveUp) await audit(pool, 'system', 'delivery.failed', job.message_id ?? job.sent_id ?? job.id, { kind: job.kind, rcpt: job.rcpt, reason: text });
      log.error({ err, job: job.id, giveUp }, 'could not hand over mail');
    }
  }
  return jobs.length;
}
