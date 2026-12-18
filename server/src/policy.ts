// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { createServer, type Server } from 'node:net';
import { count, pool } from './db.js';
import { config } from './config.js';
import { findRecipient } from './messages.js';
import { readBounceAddress } from './crypto.js';
import { getSettings } from './settings.js';
import { log } from './log.js';

/** Counts events per key in fixed one-hour windows. */
export class HourlyLimit {
  private window = 0;
  private hits = new Map<string, number>();
  over(key: string, max: number, now = Date.now()): boolean {
    const window = Math.floor(now / 3600_000);
    if (window !== this.window || this.hits.size > 200_000) { this.window = window; this.hits.clear(); }
    const n = (this.hits.get(key) ?? 0) + 1;
    this.hits.set(key, n);
    return n > max;
  }
}

const perIp = new HourlyLimit();
const perSender = new HourlyLimit();

/** Mail from a signed-in user: only from their own addresses. The daily limit is checked in sending.ts. */
async function decideSubmission(a: Record<string, string>): Promise<string> {
  const user = await findRecipient(pool, `${a.sasl_username!.split('@')[0]}@${config.domain}`);
  if (!user?.can_send) return 'REJECT 5.7.1 This account may not send mail';
  if ((await findRecipient(pool, a.sender ?? ''))?.id !== user.id) return `REJECT 5.7.1 You can only send from your own addresses, such as ${user.local_part}@${config.domain}`;
  const rcpt = (a.recipient ?? '').toLowerCase();
  if (rcpt.endsWith(`@${config.domain}`) && !(await findRecipient(pool, rcpt))) return 'REJECT 5.1.1 No such mailbox';
  return 'DUNNO';
}

/** Answers Postfix for each RCPT TO, so unknown users are refused during the SMTP session and never bounced. */
export async function decide(a: Record<string, string>): Promise<string> {
  // Postfix fills this in only on the ports for users, after the password was checked.
  if (a.sasl_username) return decideSubmission(a);
  const rcpt = a.recipient ?? '';
  const isBounce = rcpt.toLowerCase().endsWith(`@${config.domain}`) && !!readBounceAddress(rcpt.split('@')[0] ?? '');
  if (!isBounce && !(await findRecipient(pool, rcpt))) {
    await count(pool, 'rejected_unknown_user');
    // Guessing addresses uses up the sender's allowance too.
    perIp.over(a.client_address ?? '', Infinity);
    return 'REJECT 5.1.1 No such mailbox';
  }
  const s = await getSettings(pool);
  const limited = perIp.over(a.client_address ?? '', s.smtpPerIpPerHour) ||
    (!!a.sender && perSender.over(a.sender.toLowerCase(), s.smtpPerSenderPerHour));
  if (limited) {
    await count(pool, 'rate_limited');
    return 'DEFER_IF_PERMIT 4.7.1 Too much mail from you right now, try again later';
  }
  return 'DUNNO';
}

/** Postfix policy protocol: name=value lines, an empty line, one "action=" answer. */
export function createPolicyServer(): Server {
  return createServer((socket) => {
    let buffer = '';
    let queue = Promise.resolve();
    socket.setTimeout(600_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 100_000) return socket.destroy();
      for (let end; (end = buffer.indexOf('\n\n')) >= 0;) {
        const attributes = Object.fromEntries(buffer.slice(0, end).split('\n').map((line) => {
          const eq = line.indexOf('=');
          return [line.slice(0, eq), line.slice(eq + 1)];
        }));
        buffer = buffer.slice(end + 2);
        queue = queue.then(() => decide(attributes)).catch((err) => {
          log.error({ err }, 'policy check failed');
          return 'DEFER_IF_PERMIT 4.3.0 Temporary failure, try again later';
        }).then((action) => { socket.write(`action=${action}\n\n`); });
      }
    });
  });
}
