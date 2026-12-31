// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { config } from './config.js';
import { one, pool, rows, tx } from './db.js';
import { findRecipient } from './messages.js';
import { compose } from './mime.js';
import { deliverInternal } from './sending.js';
import { getSettings } from './settings.js';
import { heldReminderMail } from './templates.js';
import { log } from './log.js';

/** Subject lines in one reminder. The rest is only counted. */
const LISTED = 20;
/**
 * Users who want reminders, whose last one is long enough ago, and who have mail waiting for payment now.
 * With a chosen hour, one goes out only during that hour of the user's day, and days are counted by their calendar.
 */
const DUE = `u.active AND u.held_reminder_days IS NOT NULL
  AND CASE WHEN u.held_reminder_hour IS NULL
    THEN u.held_reminded_at IS NULL OR u.held_reminded_at <= now() - make_interval(days => u.held_reminder_days)
    ELSE extract(hour FROM now() AT TIME ZONE u.held_reminder_tz) = u.held_reminder_hour
      AND (u.held_reminded_at IS NULL
        OR (now() AT TIME ZONE u.held_reminder_tz)::date - (u.held_reminded_at AT TIME ZONE u.held_reminder_tz)::date >= u.held_reminder_days)
    END
  AND EXISTS (SELECT 1 FROM messages m WHERE m.user_id = u.id AND m.status = 'held' AND m.expires_at > now())`;

/** Tells users about their held mail, as often as each of them chose. It arrives like any other mail. */
export async function sendHeldReminders(): Promise<number> {
  let sent = 0;
  for (const { id } of await rows(pool, `SELECT u.id FROM users u WHERE ${DUE}`)) {
    try {
      if (await remind(id)) sent++;
    } catch (err) {
      log.error({ err, user: id }, 'could not send a held mail reminder');
    }
  }
  return sent;
}

async function remind(userId: string): Promise<boolean> {
  return tx(async (c) => {
    // Asked again in the UPDATE, so that two runs at once cannot both send.
    const user = await one(c, `UPDATE users u SET held_reminded_at = now() WHERE u.id = $1 AND ${DUE} RETURNING u.local_part`, [userId]);
    const to = user && await findRecipient(c, `${user.local_part}@${config.domain}`);
    if (!to) return false;
    const held = await rows(c,
      `SELECT subject, from_addr, count(*) OVER ()::int AS total FROM messages WHERE user_id = $1 AND status = 'held' AND expires_at > now()
        ORDER BY received_at DESC LIMIT ${LISTED}`, [userId]);
    if (!held.length) return false;
    const mail = heldReminderMail({
      address: to.address, total: held[0]!.total, holdDays: (await getSettings(c)).holdDays, link: `${config.publicUrl}/mail`,
      settingsLink: `${config.publicUrl}/mail/account`, items: held.map((m) => ({ subject: m.subject, fromAddr: m.from_addr })),
    });
    const from = { name: config.siteName, address: `noreply@${config.domain}` };
    const raw = await compose({ from, to: to.address, ...mail, headers: { 'Auto-Submitted': 'auto-generated' } });
    await deliverInternal(c, to, raw, { fromAddr: from.address, fromName: from.name, subject: mail.subject, messageId: null });
    return true;
  });
}
