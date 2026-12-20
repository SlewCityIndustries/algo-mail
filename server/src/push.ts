// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.
//
// Push notifications to the mobile app when new mail reaches a mailbox. Optional: nothing happens until the keys
// below are configured. Android phones are reached through Firebase Cloud Messaging (HTTP v1), iPhones directly
// through Apple's push service (APNs). Both use keys that belong to whoever publishes the app in the stores.
//
//   PUSH_FCM_KEY_FILE    Firebase service account key (JSON), for Android
//   PUSH_APNS_KEY_FILE   APNs auth key (.p8), for iOS, with APNS_KEY_ID, APNS_TEAM_ID and APNS_TOPIC (the bundle ID)
//   PUSH_PREVIEW         full: sender and subject (default); sender: sender only; none: just "New mail"

import { createSign, createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http2 from 'node:http2';
import { config } from './config.js';
import { one, pool, rows, type Row } from './db.js';
import { log } from './log.js';

/** NAME, or the contents of the file named by NAME_FILE; empty when neither is set. Re-read on each use. */
function optional(name: string): string {
  const file = process.env[`${name}_FILE`];
  try {
    return (file ? readFileSync(file, 'utf8') : process.env[name] ?? '').trim();
  } catch {
    return '';
  }
}

interface FcmKey { project_id: string; client_email: string; private_key: string }
interface ApnsKey { key: string; keyId: string; teamId: string; topic: string }

export function pushConfig(): { fcm: FcmKey | null; apns: ApnsKey | null; preview: 'full' | 'sender' | 'none' } {
  let fcm: FcmKey | null = null;
  const fcmText = optional('PUSH_FCM_KEY');
  if (fcmText) {
    try {
      const k = JSON.parse(fcmText);
      if (k.project_id && k.client_email && k.private_key) fcm = k;
      else log.warn('PUSH_FCM_KEY is not a Firebase service account key');
    } catch {
      log.warn('PUSH_FCM_KEY is not valid JSON');
    }
  }
  const apnsKey = optional('PUSH_APNS_KEY');
  const keyId = optional('APNS_KEY_ID'), teamId = optional('APNS_TEAM_ID'), topic = optional('APNS_TOPIC');
  const apns = apnsKey && keyId && teamId && topic ? { key: apnsKey, keyId, teamId, topic } : null;
  if (apnsKey && !apns) log.warn('PUSH_APNS_KEY is set, but APNS_KEY_ID, APNS_TEAM_ID or APNS_TOPIC is missing');
  const p = optional('PUSH_PREVIEW');
  return { fcm, apns, preview: p === 'sender' || p === 'none' ? p : 'full' };
}

const b64url = (data: string | Buffer): string => Buffer.from(data).toString('base64url');

/** A JSON Web Token, signed with RS256 (Google) or ES256 (Apple). */
export function signJwt(alg: 'RS256' | 'ES256', header: object, payload: object, pem: string): string {
  const input = `${b64url(JSON.stringify({ alg, typ: 'JWT', ...header }))}.${b64url(JSON.stringify(payload))}`;
  const signer = createSign('SHA256');
  signer.update(input);
  // JWTs carry ECDSA signatures as plain r|s, not DER.
  const sig = signer.sign(alg === 'ES256' ? { key: createPrivateKey(pem), dsaEncoding: 'ieee-p1363' } : createPrivateKey(pem));
  return `${input}.${b64url(sig)}`;
}

// ---- Firebase Cloud Messaging (Android) ------------------------------------------------------------------------

let googleToken: { key: string; token: string; expires: number } | null = null;

async function fcmAccessToken(k: FcmKey): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (googleToken && googleToken.key === k.client_email && googleToken.expires > now + 60) return googleToken.token;
  const tokenUrl = process.env.PUSH_FCM_TOKEN_URL || 'https://oauth2.googleapis.com/token';
  const assertion = signJwt('RS256', {}, {
    iss: k.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  }, k.private_key);
  const res = await fetch(tokenUrl, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.json().catch(() => ({})) as { access_token?: string; expires_in?: number; error_description?: string };
  if (!res.ok || !body.access_token) throw new Error(`Google refused the Firebase key: ${body.error_description ?? res.status}`);
  googleToken = { key: k.client_email, token: body.access_token, expires: now + (body.expires_in ?? 3600) };
  return body.access_token;
}

/** 'gone' means the app was removed or the token replaced: forget the device. */
type Outcome = 'sent' | 'gone' | { error: string };

async function sendFcm(k: FcmKey, token: string, n: Notification): Promise<Outcome> {
  const base = process.env.PUSH_FCM_URL || 'https://fcm.googleapis.com';
  const res = await fetch(`${base}/v1/projects/${encodeURIComponent(k.project_id)}/messages:send`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await fcmAccessToken(k)}`, 'content-type': 'application/json' },
    body: JSON.stringify({ message: {
      token,
      notification: { title: n.title, body: n.body },
      data: n.data,
      android: { priority: 'high', collapse_key: n.collapse, notification: { channel_id: 'mail', tag: n.collapse, sound: 'default' } },
    } }),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.ok) return 'sent';
  const body = await res.json().catch(() => ({})) as { error?: { message?: string; status?: string; details?: { errorCode?: string }[] } };
  const code = body.error?.details?.find((d) => d.errorCode)?.errorCode ?? body.error?.status ?? '';
  if (res.status === 404 || code === 'UNREGISTERED' || (code === 'INVALID_ARGUMENT' && /token/i.test(body.error?.message ?? ''))) return 'gone';
  if (res.status === 401) googleToken = null;
  return { error: `FCM ${res.status} ${code} ${body.error?.message ?? ''}`.trim().slice(0, 300) };
}

// ---- Apple Push Notification service (iOS) ---------------------------------------------------------------------

let appleToken: { key: string; token: string; at: number } | null = null;

function apnsJwt(k: ApnsKey): string {
  const now = Math.floor(Date.now() / 1000);
  // Apple wants a token between 20 and 60 minutes old at most, and refuses one renewed too often.
  if (appleToken && appleToken.key === k.keyId && now - appleToken.at < 40 * 60) return appleToken.token;
  appleToken = { key: k.keyId, token: signJwt('ES256', { kid: k.keyId }, { iss: k.teamId, iat: now }, k.key), at: now };
  return appleToken.token;
}

function apnsRequest(origin: string, k: ApnsKey, token: string, payload: object, collapse: string): Promise<{ status: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const client = http2.connect(origin);
    client.setTimeout(15_000, () => client.destroy(new Error('APNs did not answer')));
    client.on('error', reject);
    const req = client.request({
      ':method': 'POST', ':path': `/3/device/${token}`, authorization: `bearer ${apnsJwt(k)}`,
      'apns-topic': k.topic, 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-collapse-id': collapse,
      'content-type': 'application/json',
    });
    let status = 0, data = '';
    req.on('response', (h) => { status = Number(h[':status']); });
    req.setEncoding('utf8');
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      client.close();
      let reason = '';
      try { reason = JSON.parse(data).reason ?? ''; } catch { /* empty body on success */ }
      resolve({ status, reason });
    });
    req.on('error', (err) => { client.destroy(); reject(err); });
    req.end(JSON.stringify(payload));
  });
}

async function sendApns(k: ApnsKey, token: string, n: Notification): Promise<Outcome> {
  const payload = { aps: { alert: { title: n.title, body: n.body }, sound: 'default', 'thread-id': n.data.to }, ...n.data };
  const production = process.env.APNS_URL || 'https://api.push.apple.com';
  let r = await apnsRequest(production, k, token, payload, n.collapse);
  // Apps run from Xcode have tokens for Apple's test service. Only the tokens tell them apart.
  if (r.status === 400 && r.reason === 'BadDeviceToken' && !process.env.APNS_URL) {
    r = await apnsRequest('https://api.sandbox.push.apple.com', k, token, payload, n.collapse);
  }
  if (r.status === 200) return 'sent';
  if (r.status === 410 || r.reason === 'BadDeviceToken' || r.reason === 'Unregistered' || r.reason === 'DeviceTokenNotForTopic') return 'gone';
  if (r.status === 403) appleToken = null;
  return { error: `APNs ${r.status} ${r.reason}`.trim() };
}

// ---- New mail --------------------------------------------------------------------------------------------------

interface Notification { title: string; body: string; collapse: string; data: Record<string, string> }

export function buildNotification(m: Row, preview: 'full' | 'sender' | 'none'): Notification {
  const to = `${m.local_part}@${config.domain}`;
  const sender = String(m.from_name || m.from_addr || 'Unknown sender').slice(0, 100);
  const subject = String(m.subject || '(no subject)').slice(0, 180);
  return {
    title: preview === 'none' ? 'New mail' : sender,
    body: preview === 'full' ? subject : preview === 'sender' ? `New mail for ${to}` : `You have new mail at ${to}`,
    collapse: String(m.id).slice(0, 64),
    data: { kind: 'mail', to, url: `${config.webmailUrl}/?_task=mail&_mbox=INBOX` },
  };
}

/** Tells the phones of the message's user that it arrived. Never throws: mail delivery does not depend on it. */
/** rcpt: the mailbox it went into, which is another user's when a filter rule passed the message on. */
export async function notifyNewMail(messageId: string, rcpt?: string): Promise<void> {
  try {
    const cfg = pushConfig();
    if (!cfg.fcm && !cfg.apns) return;
    const m = await one(pool,
      `SELECT m.id, u.id AS user_id, m.from_name, m.from_addr, m.subject, u.local_part FROM messages m
         JOIN users u ON u.id = COALESCE((SELECT id FROM users WHERE local_part = split_part($2, '@', 1)), m.user_id)
        WHERE m.id = $1 AND u.active`, [messageId, rcpt ?? '']);
    if (!m) return;
    const devices = await rows(pool, 'SELECT id, platform, token FROM push_devices WHERE user_id = $1', [m.user_id]);
    if (!devices.length) return;
    const n = buildNotification(m, cfg.preview);
    await Promise.all(devices.map(async (d) => {
      let outcome: Outcome;
      try {
        if (d.platform === 'android' && cfg.fcm) outcome = await sendFcm(cfg.fcm, d.token, n);
        else if (d.platform === 'ios' && cfg.apns) outcome = await sendApns(cfg.apns, d.token, n);
        else return;
      } catch (err) {
        outcome = { error: String((err as Error).message).slice(0, 300) };
      }
      if (outcome === 'sent') await pool.query('UPDATE push_devices SET last_sent_at = now(), last_error = NULL WHERE id = $1', [d.id]);
      else if (outcome === 'gone') await pool.query('DELETE FROM push_devices WHERE id = $1', [d.id]);
      else {
        await pool.query('UPDATE push_devices SET last_error = $2 WHERE id = $1', [d.id, outcome.error]);
        log.warn({ device: d.id, platform: d.platform, error: outcome.error }, 'push notification failed');
      }
    }));
  } catch (err) {
    log.error({ err, message: messageId }, 'push notifications failed');
  }
}

/** The mailer holds the keys; it tells the API which platforms can be reached, so the app can say so. */
export async function recordPushAvailability(): Promise<void> {
  const cfg = pushConfig();
  const value = { android: !!cfg.fcm, ios: !!cfg.apns };
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ('push_available', $1) ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`,
    [JSON.stringify(value)]);
  if (value.android || value.ios) log.info(value, 'push notifications on');
}

export async function pushAvailability(): Promise<{ android: boolean; ios: boolean }> {
  const r = await one(pool, `SELECT value FROM settings WHERE key = 'push_available'`);
  return { android: !!r?.value?.android, ios: !!r?.value?.ios };
}
