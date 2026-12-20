// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { SMTPServer, type SMTPServerDataStream } from 'smtp-server';
import { config } from './config.js';
import { audit, one, pool, tx } from './db.js';
import { acceptInbound, findRecipient } from './messages.js';
import { checkAuth, parseMail, type Dkim } from './mime.js';
import { readBounceAddress } from './crypto.js';
import { notifySender, submitMail } from './sending.js';
import { scoreMail } from './spam.js';
import { queueRedirect } from './redirect.js';
import { log } from './log.js';

const smtpError = (code: number, message: string): Error => Object.assign(new Error(message), { responseCode: code });

/** Collects the message, hands it on, and turns the outcome into an SMTP answer. */
function collect(stream: SMTPServerDataStream, receive: (raw: Buffer) => Promise<string>, done: (err?: Error | null, text?: string) => void): void {
  const chunks: Buffer[] = [];
  stream.on('data', (c: Buffer) => { if (!stream.sizeExceeded) chunks.push(c); });
  stream.on('error', (err) => done(err));
  stream.on('end', () => {
    if (stream.sizeExceeded) return done(smtpError(552, 'Message is too large'));
    receive(Buffer.concat(chunks)).then(
      (text) => done(null, text),
      (err: Error & { responseCode?: number }) => {
        if (!err.responseCode) log.error({ err }, 'could not store a message');
        done(err.responseCode ? err : smtpError(451, 'Temporary failure'));
      });
  });
}
const base = { name: 'mailer', banner: config.siteName, logger: false, disabledCommands: ['AUTH', 'STARTTLS'], size: config.maxMessageBytes, maxClients: 20 } as const;

/** Mail from signed-in users. Postfix holds their connection open meanwhile, so they see a refusal at once. */
export function createSubmitServer(): SMTPServer {
  return new SMTPServer({
    ...base, disabledCommands: [...base.disabledCommands],
    onData(stream, session, done) {
      const from = session.envelope.mailFrom ? session.envelope.mailFrom.address : '';
      collect(stream, async (raw) => `Accepted as ${await submitMail(raw, from, session.envelope.rcptTo.map((r) => r.address))}`, done);
    },
  });
}

/**
 * Redirects from the users' filter rules. Dovecot is the only peer, checked by its fixed address. It sends one
 * message per redirect; a refusal leaves the message in the mailbox, and Dovecot logs why.
 */
export function createRedirectServer(allowedIp = config.dovecotIp): SMTPServer {
  return new SMTPServer({
    ...base, disabledCommands: [...base.disabledCommands],
    size: config.maxMessageBytes + 1024 * 1024,   // Dovecot adds a few header fields
    onConnect(session, done) {
      const ip = session.remoteAddress.replace(/^::ffff:/, '');
      // The healthcheck connects from loopback and leaves at once.
      if (allowedIp && ip !== allowedIp && ip !== '127.0.0.1') return done(smtpError(554, 'Not for you'));
      done();
    },
    onData(stream, session, done) {
      collect(stream, async (raw) => `Queued ${await queueRedirect(raw, session.envelope.rcptTo.map((r) => r.address))}`, done);
    },
  });
}

/**
 * Receives mail from Postfix on the internal network. Postfix is the only peer; it has already done TLS, size
 * limits and the recipient check, and it keeps a message queued until this server answers 250.
 */
export function createSmtpServer(dkim: Dkim, resolver?: (name: string, rr: string) => Promise<any>): SMTPServer {
  const dnsRetries = new Map<string, number>();
  return new SMTPServer({
    ...base, disabledCommands: [...base.disabledCommands],
    useXForward: true,   // Postfix passes on the real client's address and HELO, which SPF needs

    onRcptTo(address, _session, done) {
      if (readBounceAddress(address.address.split('@')[0] ?? '')) return done();
      findRecipient(pool, address.address).then(
        (user) => (user ? done() : done(smtpError(550, 'No such mailbox'))),
        (err) => { log.error({ err }, 'recipient lookup failed'); done(smtpError(451, 'Try again later')); });
    },

    onData(stream, session, done) {
      collect(stream, receive, done);

      async function receive(raw: Buffer): Promise<string> {
        const xf = session.xForward as Map<string, string | number | false> | undefined;
        const ident = xf?.get('IDENT') ? String(xf.get('IDENT')) : null;
        const envFrom = session.envelope.mailFrom ? session.envelope.mailFrom.address : '';
        const rcpts = session.envelope.rcptTo.map((r) => r.address);

        for (const address of rcpts) {
          const outboxId = readBounceAddress(address.split('@')[0] ?? '');
          if (outboxId) await recordBounce(outboxId, raw);
        }
        const users = rcpts.filter((a) => !readBounceAddress(a.split('@')[0] ?? ''));
        if (!users.length) return 'Bounce recorded';

        const mail = await parseMail(raw);
        const clientIp = session.remoteAddress;
        const auth = await checkAuth(raw, { ip: clientIp, helo: session.hostNameAppearsAs || '', sender: envFrom }, mail.fromAddr, dkim, resolver);
        // A DNS hiccup would make a good sender look unverified. Postfix retries, so ask it to, a few times.
        if (auth.tempError && !auth.ok && ident) {
          const tries = (dnsRetries.get(ident) ?? 0) + 1;
          if (dnsRetries.size > 10_000) dnsRetries.clear();
          dnsRetries.set(ident, tries);
          if (tries <= 3) throw smtpError(451, 'Temporary DNS failure while checking the sender');
          dnsRetries.delete(ident);
        }
        const spam = scoreMail(mail, auth);
        await tx(async (c) => {
          for (const address of users) {
            const to = await findRecipient(c, address);
            if (!to) continue;
            const { id, outcome } = await acceptInbound(c, to, { mail, raw, auth, spam, envFrom, clientIp, queueId: ident });
            log.info({ id, outcome, queueId: ident, to: to.address, score: spam.score, spf: auth.spf, dkim: auth.dkim, dmarc: auth.dmarc }, 'mail received');
          }
        });
        return 'Accepted';
      }
    },
  });
}

/** A delivery report for something we sent. The signed address shows which outbox entry it is about. */
async function recordBounce(outboxId: string, raw: Buffer): Promise<void> {
  const text = raw.toString('latin1');
  const reason = /^Diagnostic-Code:\s*(.+(?:\r?\n[ \t].+)*)/im.exec(text)?.[1]?.replace(/\s+/g, ' ').slice(0, 500) ?? 'The message bounced';
  // "Action: delayed" reports are only warnings; Postfix keeps trying.
  if (/^Action:\s*(delayed|delivered|relayed)/im.test(text) && !/^Action:\s*failed/im.test(text)) {
    const late = /^Action:\s*delayed/im.test(text) && await one(pool, `SELECT sent_id, rcpt FROM outbox WHERE id = $1 AND status = 'sent' AND kind = 'send'`, [outboxId]);
    if (late) await notifySender(late.sent_id, late.rcpt, reason, true);
    return;
  }
  const row = await one(pool,
    `UPDATE outbox SET status = 'bounced', last_error = $2 WHERE id = $1 AND status = 'sent' RETURNING message_id, sent_id, rcpt`, [outboxId, reason]);
  if (!row) return;
  await audit(pool, 'system', 'delivery.bounced', row.message_id ?? row.sent_id ?? outboxId, { rcpt: row.rcpt, reason });
  if (row.sent_id) await notifySender(row.sent_id, row.rcpt, reason);
}
