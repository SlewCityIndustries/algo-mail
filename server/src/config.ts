// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { readFileSync } from 'node:fs';

/** Reads NAME, or the file named by NAME_FILE (how Docker secrets arrive). */
function env(name: string, fallback?: string): string {
  const file = process.env[`${name}_FILE`];
  const value = file ? readFileSync(file, 'utf8').trim() : process.env[name];
  if (value !== undefined && value !== '') return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing setting ${name} (or ${name}_FILE)`);
}

const domain = env('MAIL_DOMAIN').toLowerCase();

export const config = {
  domain,
  /** Name of this service, shown in emails, the web app and the webmail. */
  siteName: env('SITE_NAME', 'AlgoMail'),
  publicUrl: env('PUBLIC_URL', `https://mail.${domain}`).replace(/\/+$/, ''),
  mxHost: env('MX_HOST', `mx.${domain}`),
  db: {
    host: env('DB_HOST', 'db'),
    port: Number(env('DB_PORT', '5432')),
    database: env('DB_NAME', 'algomail'),
    user: env('DB_USER', 'algomail'),
    password: env('DB_PASSWORD'),
  },
  /** Signs pay links, whitelist links and bounce addresses. Changing it voids links already sent. */
  appSecret: env('APP_SECRET'),
  httpPort: Number(env('HTTP_PORT', '3000')),
  smtpPort: Number(env('SMTP_PORT', '2525')),
  /** Mail from signed-in users, passed on by Postfix. */
  submitPort: Number(env('SUBMIT_PORT', '2526')),
  /** Redirects asked for by the users' filter rules, sent by Dovecot. */
  redirectPort: Number(env('REDIRECT_PORT', '2527')),
  /** The only address that may use the redirect port. Empty: any (tests). */
  dovecotIp: env('DOVECOT_IP', ''),
  policyPort: Number(env('POLICY_PORT', '10040')),
  postfix: { host: env('POSTFIX_HOST', 'postfix'), port: Number(env('POSTFIX_PORT', '10025')) },
  dovecot: { host: env('DOVECOT_HOST', 'dovecot'), port: Number(env('DOVECOT_LMTP_PORT', '24')) },
  webmailUrl: env('WEBMAIL_URL', `https://webmail.${domain}`).replace(/\/+$/, ''),
  dkimSelector: env('DKIM_SELECTOR', 'mail1'),
  maxMessageBytes: Number(env('MAX_MESSAGE_BYTES', String(25 * 1024 * 1024))),
  logLevel: env('LOG_LEVEL', 'info'),
};
if (config.appSecret.length < 32) throw new Error('APP_SECRET must have at least 32 characters');

/** Only the mailer gets this secret; the public API process has no access to it. */
export const loadDkimKey = (): string => env('DKIM_PRIVATE_KEY');
