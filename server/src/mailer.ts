// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { config, loadDkimKey } from './config.js';
import { migrate, pool, waitForDb } from './db.js';
import { log } from './log.js';
import { createPolicyServer } from './policy.js';
import { createRedirectServer, createSmtpServer, createSubmitServer } from './smtp-in.js';
import { runOutbox } from './outbox.js';
import { cleanup } from './messages.js';
import { reconcileX402, watchPayments } from './payments.js';
import { refreshRates } from './pricing.js';
import { recheckUserReceivers } from './receivers.js';
import { recordPushAvailability } from './push.js';
import { sendHeldReminders } from './reminders.js';

/** The mail process: receives from Postfix, sends through it, fills the mailboxes, and watches for payments. */
const dkim = { key: loadDkimKey() };
await waitForDb();
await migrate();
await recordPushAvailability();

const smtp = createSmtpServer(dkim);
smtp.on('error', (err) => log.error({ err }, 'SMTP listener error'));
smtp.listen(config.smtpPort, '0.0.0.0');
const submit = createSubmitServer();
submit.on('error', (err) => log.error({ err }, 'submission listener error'));
submit.listen(config.submitPort, '0.0.0.0');
const redirect = createRedirectServer();
redirect.on('error', (err) => log.error({ err }, 'redirect listener error'));
redirect.listen(config.redirectPort, '0.0.0.0');
const policy = createPolicyServer().listen(config.policyPort, '0.0.0.0');

let stopping = false;
const timers = new Set<NodeJS.Timeout>();
/** Runs a job again and again, never overlapping itself. A failure is logged and does not stop the next run. */
function every(name: string, seconds: number, job: () => Promise<unknown>): void {
  const run = async () => {
    const started = Date.now();
    await job().catch((err) => log.error({ err, job: name }, 'background job failed'));
    if (stopping) return;
    const timer = setTimeout(() => { timers.delete(timer); void run(); }, Math.max(500, seconds * 1000 - (Date.now() - started)));
    timers.add(timer);
  };
  void run();
}
every('rates', 600, () => refreshRates(pool));
every('outbox', 2, () => runOutbox(dkim));
every('watch', 15, watchPayments);
every('reconcile', 15, reconcileX402);
every('cleanup', 3600, () => cleanup(pool));
every('user receivers', 3600, recheckUserReceivers);
every('held reminders', 600, sendHeldReminders);
log.info('mailer is running');

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    stopping = true;
    timers.forEach(clearTimeout);
    policy.close();
    submit.close(() => {});
    redirect.close(() => {});
    smtp.close(() => void pool.end().then(() => process.exit(0)));
    setTimeout(() => process.exit(0), 8000).unref();
  });
}
