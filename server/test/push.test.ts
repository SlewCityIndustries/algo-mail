import { keys } from './env.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { migrate, one, pool, rows } from '../src/db.js';
import { buildApp } from '../src/http/app.js';
import { createInvite } from '../src/accounts.js';
import { buildNotification, notifyNewMail, recordPushAvailability, signJwt } from '../src/push.js';

const rsa = keys().pem;
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const IOS_TOKEN = 'a'.repeat(64), GONE_TOKEN = 'b'.repeat(64), ANDROID_TOKEN = 'fcm-token-1234567890:abcdefghijklmnop';

let app: FastifyInstance, google: Server, apple: http2.Http2Server, user = '';
const seen = { google: [] as any[], apple: [] as { path: string; headers: any; body: any }[] };

const call = async (method: string, url: string, body?: object, cookie?: string) => {
  const r = await app.inject({ method: method as 'GET', url, ...(body ? { payload: body } : {}), headers: cookie ? { cookie } : {} });
  return { status: r.statusCode, body: r.json() as any, cookie: r.headers['set-cookie']?.toString().split(';')[0] };
};
const signIn = async (userId: string) =>
  (await call('POST', `/api/auth/setup/${(await createInvite(pool, userId)).split('/').pop()}`, { password: 'a long test password' })).cookie!;
const listen = (s: Server | http2.Http2Server) => new Promise<number>((ok) => s.listen(0, '127.0.0.1', () => ok((s.address() as AddressInfo).port)));

before(async () => {
  await migrate();
  await pool.query(`DELETE FROM users WHERE local_part IN ('pushy', 'other1')`);
  user = (await one(pool, `INSERT INTO users (local_part) VALUES ('pushy') RETURNING id`))!.id;
  app = await buildApp();

  // Google: the OAuth token exchange and FCM.
  google = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/token') return res.end(JSON.stringify({ access_token: 'goog', expires_in: 3600 }));
      seen.google.push({ auth: req.headers.authorization, url: req.url, body: JSON.parse(body) });
      res.end('{}');
    });
  });
  const g = `http://127.0.0.1:${await listen(google)}`;
  // Apple: APNs speaks HTTP/2 only.
  apple = http2.createServer();
  apple.on('stream', (stream, headers) => {
    let body = '';
    stream.on('data', (c) => { body += c; });
    stream.on('end', () => {
      seen.apple.push({ path: String(headers[':path']), headers, body: JSON.parse(body) });
      const gone = String(headers[':path']).endsWith(GONE_TOKEN);
      stream.respond({ ':status': gone ? 410 : 200 });
      stream.end(gone ? JSON.stringify({ reason: 'Unregistered' }) : '');
    });
  });
  Object.assign(process.env, {
    PUSH_FCM_KEY: JSON.stringify({ project_id: 'proj', client_email: 'push@proj.iam.gserviceaccount.com', private_key: rsa }),
    PUSH_FCM_TOKEN_URL: `${g}/token`, PUSH_FCM_URL: g,
    PUSH_APNS_KEY: ec, APNS_KEY_ID: 'KEY123', APNS_TEAM_ID: 'TEAM123', APNS_TOPIC: 'com.example.mail',
    APNS_URL: `http://127.0.0.1:${await listen(apple)}`,
  });
});
after(async () => {
  await app.close();
  google.close();
  apple.close();
  await pool.end();
});

test('JWTs are signed the way Google (RS256) and Apple (ES256) check them', () => {
  for (const [alg, pem] of [['RS256', rsa], ['ES256', ec]] as const) {
    const [h, p, s] = signJwt(alg, { kid: 'k' }, { iss: 'me' }, pem).split('.');
    assert.deepEqual(JSON.parse(Buffer.from(h!, 'base64url').toString()), { alg, typ: 'JWT', kid: 'k' });
    assert.ok(verify('sha256', Buffer.from(`${h}.${p}`), alg === 'ES256' ? { key: createPublicKey(pem), dsaEncoding: 'ieee-p1363' } : createPublicKey(pem),
      Buffer.from(s!, 'base64url')), alg);
  }
});

test('a phone registers through the portal session; a token moves to whoever signs in last', async () => {
  assert.equal((await call('POST', '/api/me/push/devices', { platform: 'ios', token: IOS_TOKEN })).status, 401);
  const cookie = await signIn(user);
  assert.equal((await call('POST', '/api/me/push/devices', { platform: 'ios', token: 'short' }, cookie)).status, 400);
  await recordPushAvailability();
  const r = await call('POST', '/api/me/push/devices', { platform: 'ios', token: IOS_TOKEN, name: 'iPhone' }, cookie);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.available, { android: true, ios: true });
  await call('POST', '/api/me/push/devices', { platform: 'ios', token: IOS_TOKEN, name: 'iPhone' }, cookie);
  assert.equal((await call('GET', '/api/me/push', undefined, cookie)).body.devices.length, 1);

  const other = (await one(pool, `INSERT INTO users (local_part) VALUES ('other1') RETURNING id`))!.id;
  await call('POST', '/api/me/push/devices', { platform: 'ios', token: IOS_TOKEN }, await signIn(other));
  assert.equal((await one(pool, 'SELECT user_id FROM push_devices WHERE token = $1', [IOS_TOKEN]))!.user_id, other);
  assert.equal((await call('GET', '/api/me/push', undefined, cookie)).body.devices.length, 0);

  await call('POST', '/api/me/push/devices', { platform: 'ios', token: IOS_TOKEN }, cookie);
  await call('POST', '/api/me/push/devices/remove', { token: IOS_TOKEN }, await signIn(other));     // not theirs any more
  assert.ok(await one(pool, 'SELECT 1 FROM push_devices WHERE token = $1', [IOS_TOKEN]));
  await call('POST', '/api/me/push/devices/remove', { token: IOS_TOKEN }, cookie);
  assert.equal(await one(pool, 'SELECT 1 FROM push_devices WHERE token = $1', [IOS_TOKEN]), undefined);
});

test('new mail reaches every phone of its user; a phone that is gone is forgotten', async () => {
  for (const [platform, token] of [['ios', IOS_TOKEN], ['ios', GONE_TOKEN], ['android', ANDROID_TOKEN]]) {
    await pool.query('INSERT INTO push_devices (user_id, platform, token) VALUES ($1, $2, $3) ON CONFLICT (token) DO UPDATE SET user_id = $1', [user, platform, token]);
  }
  const m = (await one(pool,
    `INSERT INTO messages (user_id, source, status, rcpt_addr, from_addr, from_name, subject, size)
     VALUES ($1, 'smtp', 'released', 'pushy@example.com', 'alice@friend.test', 'Alice', 'Lunch?', 100) RETURNING id`, [user]))!.id;
  await notifyNewMail(m);

  assert.equal(seen.google.length, 1);
  assert.equal(seen.google[0].auth, 'Bearer goog');
  assert.equal(seen.google[0].url, '/v1/projects/proj/messages:send');
  assert.equal(seen.google[0].body.message.token, ANDROID_TOKEN);
  assert.deepEqual(seen.google[0].body.message.notification, { title: 'Alice', body: 'Lunch?' });
  assert.equal(seen.google[0].body.message.data.url, 'https://webmail.example.com/?_task=mail&_mbox=INBOX');

  const ios = seen.apple.find((a) => a.path === `/3/device/${IOS_TOKEN}`)!;
  assert.equal(ios.headers['apns-topic'], 'com.example.mail');
  assert.equal(ios.headers['apns-push-type'], 'alert');
  assert.match(ios.headers.authorization, /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.deepEqual(ios.body.aps.alert, { title: 'Alice', body: 'Lunch?' });

  const left = (await rows(pool, 'SELECT token, last_sent_at FROM push_devices WHERE user_id = $1', [user])).map((d) => d.token).sort();
  assert.deepEqual(left, [IOS_TOKEN, ANDROID_TOKEN].sort());
});

test('the preview setting keeps sender and subject off the push services', () => {
  const m = { id: 'x', local_part: 'pushy', from_name: 'Alice', from_addr: 'a@b.test', subject: 'Secret' };
  assert.deepEqual([buildNotification(m, 'sender').title, buildNotification(m, 'sender').body], ['Alice', 'New mail for pushy@example.com']);
  const none = buildNotification(m, 'none');
  assert.ok(!JSON.stringify(none).includes('Alice') && !JSON.stringify(none).includes('Secret'));
});
