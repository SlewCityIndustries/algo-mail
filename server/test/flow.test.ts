import { keys } from './env.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { SMTPServer } from 'smtp-server';
import algosdk from 'algosdk';
import { createTransport } from 'nodemailer';
import { dkimSign } from 'mailauth';
import { encodePaymentSignatureHeader, decodePaymentRequiredHeader } from '@x402/core/http';
import { migrate, one, pool, rows, tx } from '../src/db.js';
import { buildApp } from '../src/http/app.js';
import { createRedirectServer, createSmtpServer, createSubmitServer } from '../src/smtp-in.js';
import { decide } from '../src/policy.js';
import { bounceAddress, signId } from '../src/crypto.js';
import { addWhitelist } from '../src/whitelist.js';
import { createInvite, ensureRoleAliases } from '../src/accounts.js';
import { saveSettings, settingsSchema, NETWORKS } from '../src/settings.js';
import { quotesFor, reconcileX402, watchPayments } from '../src/payments.js';
import { SERVICE_FEE } from '../src/service-fee.js';
import { getSettings } from '../src/settings.js';
import { cleanup } from '../src/messages.js';
import { sendHeldReminders } from '../src/reminders.js';
import { buildForward, checkAuth, parseMail } from '../src/mime.js';

const NET = NETWORKS.testnet.caip2;
const USDC = '10458941';
const merchant = algosdk.generateAccount().addr.toString();
const payer = algosdk.generateAccount();
const ours = keys();
const theirs = keys();

// ---- Fake world: DNS, Algorand indexer and x402 facilitator -------------------------------------------------
const zone: Record<string, string[]> = {
  'TXT friend.test': ['v=spf1 ip4:192.0.2.10 -all'],
  'TXT s1._domainkey.friend.test': [theirs.dns],
  'TXT _dmarc.friend.test': ['v=DMARC1; p=reject'],
  'TXT spfonly.test': ['v=spf1 ip4:192.0.2.20 -all'],
  'TXT _dmarc.spfonly.test': ['v=DMARC1; p=reject'],
};
const resolver = async (name: string, type: string) => {
  const found = zone[`${type} ${name}`];
  if (!found) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
  return found.map((t) => [t]);
};
const chain = { round: 5000, txs: new Map<string, any>(), accounts: new Map<string, { amount: number; assets: string[] }>(),
  /** Signed transactions the fake node reports as confirmed, by txid. */
  confirmed: new Map<string, Uint8Array>(), sent: [] as Buffer[] };
const fac = { verify: { isValid: true } as any, settle: null as null | ((txid: string) => { status: number; body: any } | 'hang'), settles: 0 };
let world: Server;
function startWorld(): Promise<number> {
  world = createServer((req, res) => {
    let body = '';
    req.setEncoding('latin1');
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x');
      const send = (status: number, data: object) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (url.pathname === '/supported') return send(200, { kinds: [{ x402Version: 2, scheme: 'exact', network: NET, extra: { feePayer: merchant } }], extensions: [], signers: {} });
      if (url.pathname === '/verify') return send(200, fac.verify);
      if (url.pathname === '/settle') {
        fac.settles++;
        const p = JSON.parse(body).paymentPayload.payload;
        const signed = algosdk.decodeSignedTransaction(Buffer.from(p.paymentGroup[p.paymentIndex], 'base64'));
        const r = fac.settle?.(signed.txn.txID()) ?? { status: 200, body: { success: true, transaction: signed.txn.txID(), network: NET, payer: payer.addr.toString() } };
        return r === 'hang' ? res.destroy() : send(r.status, r.body);
      }
      if (url.pathname === '/health') return send(200, { round: chain.round });
      // Algorand node: just enough for building, sending and confirming a payment group.
      if (url.pathname === '/v2/transactions/params') {
        return send(200, { 'consensus-version': 'future', fee: 0, 'genesis-hash': 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=', 'genesis-id': 'testnet-v1.0', 'last-round': chain.round, 'min-fee': 1000 });
      }
      if (url.pathname === '/v2/status') {
        return send(200, { 'catchup-time': 0, 'last-round': chain.round, 'last-version': 'future', 'next-version': 'future', 'next-version-round': chain.round + 1,
          'next-version-supported': true, 'stopped-at-unsupported-round': false, 'time-since-last-round': 0 });
      }
      if (url.pathname.startsWith('/v2/status/wait-for-block-after/')) return send(200, { 'catchup-time': 0, 'last-round': ++chain.round, 'last-version': 'future',
        'next-version': 'future', 'next-version-round': chain.round + 1, 'next-version-supported': true, 'stopped-at-unsupported-round': false, 'time-since-last-round': 0 });
      if (url.pathname === '/v2/transactions' && req.method === 'POST') { chain.sent.push(Buffer.from(body, 'latin1')); return send(200, { txId: 'X' }); }
      const pending = /^\/v2\/transactions\/pending\/(\w+)$/.exec(url.pathname);
      if (pending) {
        const blob = chain.confirmed.get(pending[1]!);
        if (!blob) return send(404, {});
        res.writeHead(200, { 'content-type': 'application/msgpack' });
        return res.end(algosdk.encodeMsgpack(new algosdk.modelsv2.PendingTransactionResponse({ poolError: '', txn: algosdk.decodeSignedTransaction(blob), confirmedRound: chain.round })));
      }
      const byId = /^\/v2\/transactions\/(\w+)$/.exec(url.pathname);
      if (byId) { const t = chain.txs.get(byId[1]!); return t ? send(200, { 'current-round': chain.round, transaction: t }) : send(404, {}); }
      const account = /^\/v2\/accounts\/(\w+)$/.exec(url.pathname);
      if (account) {
        const a = chain.accounts.get(account[1]!) ?? { amount: 0, assets: [] };
        return send(200, { address: account[1], amount: a.amount, 'amount-without-pending-rewards': a.amount, 'min-balance': 100000, 'pending-rewards': 0, rewards: 0,
          round: chain.round, status: 'Offline', 'total-apps-opted-in': 0, 'total-assets-opted-in': a.assets.length, 'total-created-apps': 0, 'total-created-assets': 0,
          assets: a.assets.map((id) => ({ 'asset-id': Number(id), amount: 0, 'is-frozen': false })) });
      }
      if (/^\/v2\/accounts\/\w+\/transactions$/.test(url.pathname)) return send(200, { 'current-round': chain.round, transactions: [...chain.txs.values()] });
      send(404, {});
    });
  });
  return new Promise((ok) => world.listen(0, '127.0.0.1', () => ok((world.address() as AddressInfo).port)));
}
let serial = 0;
function putOnChain(p: { note: string; amount: number | string; asset?: string; receiver?: string; id?: string }): string {
  const id = p.id ?? `TX${String(++serial).replace(/\d/g, (d) => 'ABCDEFGHIJ'[Number(d)]!).padStart(50, 'Z')}`;
  const asset = p.asset ?? USDC;
  const transfer = { receiver: p.receiver ?? merchant, amount: Number(p.amount), ...(asset === '0' ? {} : { 'asset-id': Number(asset) }) };
  chain.txs.set(id, { id, sender: payer.addr.toString(), 'confirmed-round': ++chain.round, note: Buffer.from(p.note).toString('base64'), [asset === '0' ? 'payment-transaction' : 'asset-transfer-transaction']: transfer });
  return id;
}

// ---- Helpers ------------------------------------------------------------------------------------------------
let smtp: SMTPServer, submit: SMTPServer, redirect: SMTPServer, app: FastifyInstance, smtpPort = 0, submitPort = 0, redirectPort = 0, bob = '', admin = '';
const last = () => one(pool, 'SELECT * FROM messages ORDER BY received_at DESC, id LIMIT 1');
const get = (id: string) => one(pool, 'SELECT * FROM messages WHERE id = $1', [id]);

async function mailFrom(o: { from?: string; env?: string; ip?: string; sign?: boolean; to?: string | string[]; headers?: string; body?: string; subject?: string } = {}) {
  const from = o.from ?? 'alice@friend.test';
  let raw = Buffer.from(`${o.headers ?? ''}From: Alice <${from}>\r\nTo: bob@example.com\r\nSubject: ${o.subject ?? 'Hello Bob'}\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\nDate: Thu, 17 Dec 2026 10:00:00 +0000\r\nContent-Type: text/plain\r\n\r\n${o.body ?? 'Secret body text'}\r\n`);
  if (o.sign ?? true) {
    const { signatures } = await dkimSign(raw, { signatureData: [{ signingDomain: 'friend.test', selector: 's1', privateKey: theirs.pem }] });
    raw = Buffer.concat([Buffer.from(signatures), raw]);
  }
  const client = createTransport({ host: '127.0.0.1', port: smtpPort, secure: false, ignoreTLS: true, name: 'mx.friend.test' });
  // checkAuth sees the test client's address; XFORWARD itself is covered by the end-to-end test.
  await client.sendMail({ envelope: { from: o.env ?? from, to: o.to ?? 'bob@example.com' }, raw });
  return (await last())!;
}
const call = async (method: string, url: string, body?: object, cookie?: string, headers: Record<string, string> = {}) => {
  const r = await app.inject({ method: method as 'GET', url, ...(body ? { payload: body } : {}), headers: { ...(cookie ? { cookie } : {}), ...headers }, remoteAddress: `10.0.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` });
  return { status: r.statusCode, body: r.json() as any, headers: r.headers, cookie: r.headers['set-cookie']?.toString().split(';')[0] };
};
async function signIn(userId: string): Promise<string> {
  const link = await createInvite(pool, userId);
  return (await call('POST', `/api/auth/setup/${link.split('/').pop()}`, { password: 'a long test password' })).cookie!;
}
const agentMail = (subject: string) => ({ to: 'bob@example.com', reply_to: 'bot@agent.test', subject, text: 'From an agent' });
function signedPayment(required: any, over: { amount?: bigint; receiver?: string } = {}) {
  const accepted = required.accepts[0];
  const txn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: payer.addr, receiver: over.receiver ?? accepted.payTo, amount: over.amount ?? BigInt(accepted.amount), assetIndex: BigInt(accepted.asset),
    note: crypto.getRandomValues(new Uint8Array(8)),
    suggestedParams: { fee: 0, minFee: 1000, flatFee: true, firstValid: chain.round, lastValid: chain.round + 1000, genesisHash: Buffer.from('SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=', 'base64'), genesisID: 'testnet-v1.0' },
  });
  return { txid: txn.txID(), header: encodePaymentSignatureHeader({ x402Version: 2, accepted, payload: { paymentGroup: [Buffer.from(txn.signTxn(payer.sk)).toString('base64')], paymentIndex: 0 } }) };
}

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await migrate();
  const base = `http://127.0.0.1:${await startWorld()}`;
  await saveSettings(pool, settingsSchema.parse({ algorandNetwork: 'testnet', payToAlgorand: merchant, facilitatorUrl: base, indexerUrl: base, algodUrl: base }));
  bob = (await one(pool, `INSERT INTO users (local_part, delivery_mode, forward_to) VALUES ('bob','forward','bob@gmail.test') RETURNING id`))!.id;
  admin = (await one(pool, `INSERT INTO users (local_part, role) VALUES ('root1','admin') RETURNING id`))!.id;
  await ensureRoleAliases(pool, admin);
  smtp = createSmtpServer({ key: ours.pem }, resolver);
  await new Promise<void>((ok) => smtp.listen(0, '127.0.0.1', () => ok()));
  smtpPort = (smtp.server.address() as AddressInfo).port;
  submit = createSubmitServer();
  await new Promise<void>((ok) => submit.listen(0, '127.0.0.1', () => ok()));
  submitPort = (submit.server.address() as AddressInfo).port;
  redirect = createRedirectServer('');
  await new Promise<void>((ok) => redirect.listen(0, '127.0.0.1', () => ok()));
  redirectPort = (redirect.server.address() as AddressInfo).port;
  app = await buildApp();
});
after(async () => { await app.close(); smtp.close(() => {}); submit.close(() => {}); redirect.close(() => {}); world.close(); await pool.end(); });

// ---- Receiving ----------------------------------------------------------------------------------------------
test('an unknown but verified sender is held and gets a payment link', async () => {
  const m = await mailFrom();
  assert.equal(m.status, 'held');
  assert.equal(m.auth_ok, true);
  assert.equal(m.autoreply, 'sent');
  assert.equal((await rows(pool, `SELECT * FROM outbox WHERE message_id = $1`, [m.id])).map((o) => o.kind).join(), 'autoreply');
});
test('a forged sender is held without any reply (no backscatter)', async () => {
  const m = await mailFrom({ sign: false });
  assert.equal(m.auth_ok, false);
  assert.ok(['held', 'blocked'].includes(m.status));
  assert.equal(await one(pool, `SELECT 1 FROM outbox WHERE message_id = $1`, [m.id]), undefined);
});
test('automatic mail, lists and bounces get no reply', async () => {
  for (const o of [{ headers: 'Auto-Submitted: auto-generated\r\n' }, { headers: 'List-Id: <x.friend.test>\r\n' }, { env: '' }, { from: 'no-reply@friend.test' }]) {
    const m = await mailFrom(o);
    assert.equal(m.status, 'held');
    assert.notEqual(m.autoreply, 'sent', JSON.stringify(o));
  }
});
test('a whitelist entry lets verified mail through, and only verified mail', async () => {
  const r = await tx((c) => addWhitelist(c, { userId: bob, pattern: 'carol@friend.test' }));
  const real = await mailFrom({ from: 'carol@friend.test' });
  assert.deepEqual([real.status, real.release_reason], ['released', 'whitelist']);
  const forged = await mailFrom({ from: 'carol@friend.test', sign: false });
  assert.notEqual(forged.status, 'released');
  await pool.query('DELETE FROM whitelist WHERE id = $1', [r!.entry.id]);
});
test('adding to the whitelist releases mail that is already held', async () => {
  const m = await mailFrom({ from: 'dave@friend.test' });
  assert.equal(m.status, 'held');
  const r = await tx((c) => addWhitelist(c, { userId: null, pattern: 'dave@friend.test' }));
  assert.equal(r!.released, 1);
  assert.equal((await get(m.id))!.status, 'released');
});
test('a domain entry covers subdomains only when asked to', async () => {
  await addWhitelist(pool, { userId: bob, pattern: 'parent.test', allowUnauthenticated: true });
  assert.equal((await mailFrom({ from: 'x@parent.test', sign: false })).status, 'released');
  assert.notEqual((await mailFrom({ from: 'x@sub.parent.test', sign: false })).status, 'released');
  assert.notEqual((await mailFrom({ from: 'x@evilparent.test', sign: false })).status, 'released');
  await addWhitelist(pool, { userId: bob, pattern: '*.parent.test', allowUnauthenticated: true });
  assert.equal((await mailFrom({ from: 'x@sub.parent.test', sign: false })).status, 'released');
});
test('postmaster and abuse accept everything; unknown users are refused', async () => {
  assert.equal((await mailFrom({ to: 'abuse@example.com', sign: false })).release_reason, 'exempt');
  await assert.rejects(mailFrom({ to: 'nobody@example.com' }), /No such mailbox/);
  await assert.rejects(mailFrom({ to: 'bob@elsewhere.test' }), /No such mailbox/);
  assert.match(await decide({ recipient: 'nobody@example.com', client_address: '203.0.113.1' }), /^REJECT/);
  assert.equal(await decide({ recipient: 'bob@example.com', client_address: '203.0.113.1', sender: 'a@b.test' }), 'DUNNO');
  for (let i = 0; i < 60; i++) await decide({ recipient: 'bob@example.com', client_address: `203.0.113.${i}`, sender: 'flood@b.test' });
  assert.match(await decide({ recipient: 'bob@example.com', client_address: '203.0.113.99', sender: 'flood@b.test' }), /^DEFER/);
});
test('a forwarding loop is stopped', async () => {
  assert.equal((await mailFrom({ headers: 'X-AlgoMail-Loop: bob@example.com\r\n' })).status, 'blocked');
});

// ---- Paying on chain ----------------------------------------------------------------------------------------
/** The 0.1 ALGO service fee for a message, as a transfer on chain. */
const payFee = (id: string, o: { amount?: number; receiver?: string } = {}) =>
  putOnChain({ note: `algomail-fee:${id}`, amount: o.amount ?? 100_000, asset: '0', receiver: o.receiver ?? SERVICE_FEE.address });
async function heldWithQuote() {
  const m = await mailFrom({ from: `u${++serial}@friend.test` });
  const quote = (await quotesFor(pool, await getSettings(pool), m as any)).find((q) => q.asset_id === USDC)!;
  return { m, quote, note: `algomail:${m.id}` };
}
test('the watcher releases a message once it is paid, and asks about the whitelist', async () => {
  const { m, quote, note } = await heldWithQuote();
  assert.equal(quote.amount, '50000');
  putOnChain({ note, amount: quote.amount });
  await watchPayments();
  assert.equal((await get(m.id))!.status, 'held', 'the postage alone is not enough: the service fee is missing');
  payFee(m.id);
  await watchPayments();
  await watchPayments();   // the same transfers again must change nothing
  const after = (await get(m.id))!;
  assert.deepEqual([after.status, after.release_reason], ['released', 'paid']);
  assert.equal((await rows(pool, 'SELECT * FROM payments WHERE message_id = $1', [m.id])).length, 1);
  assert.equal((await rows(pool, `SELECT * FROM outbox WHERE message_id = $1 AND kind = 'forward'`, [m.id])).length, 1);
  assert.ok(await one(pool, 'SELECT 1 FROM whitelist_prompts WHERE from_addr = $1', [m.from_addr]));
});
test('wrong asset, receiver or note releases nothing; part payments add up', async () => {
  const { m, quote, note } = await heldWithQuote();
  putOnChain({ note, amount: quote.amount, asset: '999' });
  putOnChain({ note, amount: quote.amount, receiver: payer.addr.toString() });
  putOnChain({ note: `algomail:${crypto.randomUUID()}`, amount: quote.amount });
  putOnChain({ note, amount: 30_000 });
  payFee(m.id);
  await watchPayments();
  assert.equal((await get(m.id))!.status, 'held');
  putOnChain({ note, amount: 20_000 });
  await watchPayments();
  assert.equal((await get(m.id))!.status, 'released');
});
test('the pay page hides blocked mail and refuses foreign tokens and transactions', async () => {
  const { m } = await heldWithQuote();
  const token = signId('pay', m.id);
  const page = await call('GET', `/api/public/pay/${token}`);
  assert.equal(page.body.status, 'held');
  assert.equal(JSON.stringify(page.body).includes('Secret body'), false);
  assert.equal((await call('GET', `/api/public/pay/${signId('whitelist', m.id)}`)).status, 404);
  const foreign = signedPayment({ accepts: [{ payTo: merchant, amount: '50000', asset: USDC }] });
  const blob = JSON.parse(Buffer.from(foreign.header, 'base64').toString()).payload.paymentGroup[0];
  assert.equal((await call('POST', `/api/public/pay/${token}/submit`, { optionId: page.body.options[0].id, signed: [blob] })).status, 400);
  const other = putOnChain({ note: 'algomail:other', amount: 50_000 });
  assert.equal((await call('POST', `/api/public/pay/${token}/check`, { txid: other })).body.outcome, 'unmatched');
});
test('a payment that arrives shortly after expiry still delivers', async () => {
  const { m, quote, note } = await heldWithQuote();
  await pool.query(`UPDATE messages SET expires_at = now() - interval '1 hour' WHERE id = $1`, [m.id]);
  await cleanup(pool);
  assert.equal((await get(m.id))!.status, 'expired');
  payFee(m.id);
  putOnChain({ note, amount: quote.amount });
  await watchPayments();
  assert.equal((await get(m.id))!.status, 'released');
});

test('the service fee: a wrong receiver or another server\'s message counts for nothing, parts add up; fee first, then postage', async () => {
  const { m, quote, note } = await heldWithQuote();
  payFee(m.id, { receiver: merchant });
  payFee(m.id, { amount: 99_999 });
  payFee(crypto.randomUUID());
  putOnChain({ note, amount: quote.amount });
  await watchPayments();
  assert.equal((await get(m.id))!.status, 'held');
  const token = signId('pay', m.id);
  let page = (await call('GET', `/api/public/pay/${token}`)).body;
  assert.deepEqual([page.postagePaid, page.serviceFee.paid, page.serviceFee.address, page.serviceFee.note], [true, false, SERVICE_FEE.address, `algomail-fee:${m.id}`]);
  // 99 999 + 1 adds up to the fee, pasted as a transaction id.
  const rest = payFee(m.id, { amount: 1 });
  assert.equal((await call('POST', `/api/public/pay/${token}/check`, { txid: rest })).body.outcome, 'released');
  page = (await call('GET', `/api/public/pay/${token}`)).body;
  assert.equal(page.status, 'released');
  assert.equal(page.payments.filter((p: any) => p.display.endsWith('ALGO service fee')).length, 2, 'both parts of the fee are listed');

  const second = await heldWithQuote();
  payFee(second.m.id);
  await watchPayments();
  assert.equal((await get(second.m.id))!.status, 'held', 'the fee alone is not enough');
  putOnChain({ note: second.note, amount: second.quote.amount });
  await watchPayments();
  assert.equal((await get(second.m.id))!.status, 'released');
  assert.equal(SERVICE_FEE.address, 'SCPNGRT5VK7DQIIVCCCRXKUIVTPCRGWZAYORIED3YE2H33OWHQAEUX6GCM');
  assert.ok(algosdk.isValidAddress(SERVICE_FEE.address));
});
test('Pera pays the postage and the service fee as one group with a 0.003 ALGO network fee', async () => {
  const { m, quote } = await heldWithQuote();
  const token = signId('pay', m.id);
  const page = (await call('GET', `/api/public/pay/${token}`)).body;
  const optionId = page.options.find((o: any) => o.assetId === USDC).id;
  const built = await call('POST', `/api/public/pay/${token}/build`, { optionId, sender: payer.addr.toString() });
  assert.equal(built.status, 200);
  const txns = built.body.txns.map((t: string) => algosdk.decodeUnsignedTransaction(Buffer.from(t, 'base64')));
  assert.equal(txns.length, 2);
  const [postage, fee] = txns;
  assert.deepEqual([postage.assetTransfer.receiver.toString(), postage.assetTransfer.amount, Buffer.from(postage.note).toString()],
    [merchant, BigInt(quote.amount), `algomail:${m.id}`]);
  assert.deepEqual([fee.payment.receiver.toString(), fee.payment.amount, Buffer.from(fee.note).toString()],
    [SERVICE_FEE.address, 100_000n, `algomail-fee:${m.id}`]);
  assert.deepEqual([postage.fee, fee.fee], [0n, 3000n], 'the whole network fee, 0.003 ALGO, is pooled on the fee transfer');
  assert.ok(postage.group && Buffer.from(postage.group).equals(Buffer.from(fee.group)));
  const signed = txns.map((t: algosdk.Transaction) => t.signTxn(payer.sk));
  const b64 = signed.map((x: Uint8Array) => Buffer.from(x).toString('base64'));
  // Leaving out the fee, or sending the two in another order, is refused before anything is broadcast.
  assert.equal((await call('POST', `/api/public/pay/${token}/submit`, { optionId, signed: [b64[0]] })).status, 400);
  assert.equal((await call('POST', `/api/public/pay/${token}/submit`, { optionId, signed: [b64[1], b64[0]] })).status, 400);
  assert.equal(chain.sent.length, 0);
  chain.confirmed.set(postage.txID(), signed[0]);
  const paid = await call('POST', `/api/public/pay/${token}/submit`, { optionId, signed: b64 });
  assert.deepEqual([paid.status, paid.body.outcome], [200, 'released']);
  assert.equal(chain.sent.length, 1);
  assert.equal(chain.sent[0]!.length, signed[0].length + signed[1].length, 'both transfers go out together');
  assert.equal((await one(pool, 'SELECT count(*)::int AS n FROM service_fees WHERE message_id = $1', [m.id]))!.n, 1);
  assert.equal((await call('POST', `/api/public/pay/${token}/build`, { optionId, sender: payer.addr.toString() })).status, 409);

  // When the postage already arrived from another wallet, Pera pays only the fee, alone, at the normal network fee.
  const other = await heldWithQuote();
  putOnChain({ note: other.note, amount: other.quote.amount });
  await watchPayments();
  const otherToken = signId('pay', other.m.id);
  const otherOption = (await call('GET', `/api/public/pay/${otherToken}`)).body.options.find((o: any) => o.assetId === USDC).id;
  const only = (await call('POST', `/api/public/pay/${otherToken}/build`, { optionId: otherOption, sender: payer.addr.toString() })).body.txns;
  assert.equal(only.length, 1);
  const feeOnly = algosdk.decodeUnsignedTransaction(Buffer.from(only[0], 'base64'));
  assert.deepEqual([feeOnly.payment!.receiver.toString(), feeOnly.group], [SERVICE_FEE.address, undefined]);
});

// ---- x402 ---------------------------------------------------------------------------------------------------
const x402 = (subject: string, header?: string) => call('POST', '/api/x402/send', agentMail(subject), undefined, header ? { 'payment-signature': header } : {});

test('x402: 402 with requirements, then paid and accepted', async () => {
  const first = await x402('paid');
  assert.equal(first.status, 402);
  const required = decodePaymentRequiredHeader(first.headers['payment-required'] as string) as any;
  assert.deepEqual(required.accepts.map((a: any) => [a.network, a.asset, a.amount, a.payTo, a.extra.feePayer]), [[NET, USDC, '50000', merchant, merchant]]);
  const pay = signedPayment(required);
  const done = await x402('paid', pay.header);
  assert.equal(done.status, 200);
  assert.equal(done.body.status, 'accepted');
  assert.ok(done.headers['payment-response']);
  const m = (await get(done.body.id))!;
  assert.deepEqual([m.status, m.release_reason, m.source], ['released', 'paid', 'x402']);
  // Same payment, same email: same answer, no second settlement. Same payment, other email: refused.
  const settles = fac.settles;
  assert.equal((await x402('paid', pay.header)).body.id, done.body.id);
  assert.equal((await x402('other', pay.header)).status, 409);
  assert.equal(fac.settles, settles);
});
test('x402: underpaying or paying somebody else is refused even if the facilitator would agree', async () => {
  const { body } = await x402('cheat');
  assert.equal((await x402('cheat', signedPayment(body, { amount: 1n }).header)).status, 402);
  assert.equal((await x402('cheat', signedPayment(body, { receiver: payer.addr.toString() }).header)).status, 402);
  const lowered = { accepts: [{ ...body.accepts[0], amount: '1' }] };
  assert.equal((await x402('cheat', signedPayment(lowered).header)).status, 402);
  fac.verify = { isValid: false, invalidReason: 'invalid_exact_avm_simulation_failed' };
  assert.equal((await x402('cheat', signedPayment(body).header)).status, 402);
  fac.verify = { isValid: true };
  assert.equal(await one(pool, `SELECT 1 FROM messages WHERE subject = 'cheat'`), undefined);
  assert.equal((await x402('cheat', 'garbage')).status, 400);
});
test('x402: a lost settlement answer is resolved from the chain', async () => {
  const { body } = await x402('lost');
  let txid = '';
  fac.settle = (id) => { txid = id; return 'hang'; };
  const pay = signedPayment(body);
  const r = await x402('lost', pay.header);
  assert.equal(r.status, 202);
  assert.equal((await get(r.body.id))!.status, 'settling');
  await pool.query(`UPDATE payments SET created_at = now() - interval '1 minute' WHERE txid = $1`, [txid]);
  await reconcileX402();
  assert.equal((await get(r.body.id))!.status, 'settling', 'not visible yet, so undecided');
  putOnChain({ id: txid, note: 'x402', amount: 50_000 });
  await reconcileX402();
  assert.equal((await get(r.body.id))!.status, 'released');

  // And one that never made it: failed only after its last valid round.
  const second = await x402('lost2', signedPayment(body).header);
  await pool.query(`UPDATE payments SET created_at = now() - interval '1 minute' WHERE txid = $1`, [txid]);
  await reconcileX402();
  assert.equal((await get(second.body.id))!.status, 'settling');
  chain.round += 2000;
  await reconcileX402();
  assert.equal((await one(pool, 'SELECT status FROM payments WHERE message_id = $1', [second.body.id]))!.status, 'failed');
  assert.equal((await get(second.body.id))!.status, 'deleted');
  fac.settle = null;
});
test('x402: a refusal before broadcast is final, and the mail is not kept', async () => {
  const { body } = await x402('refused');
  fac.settle = () => ({ status: 200, body: { success: false, errorReason: 'invalid_exact_avm_simulation_failed', transaction: '', network: NET } });
  assert.equal((await x402('refused', signedPayment(body).header)).status, 402);
  fac.settle = null;
  assert.equal((await one(pool, `SELECT status FROM messages WHERE subject = 'refused'`))!.status, 'deleted');
});

// ---- Forwarding ---------------------------------------------------------------------------------------------
test('forwarded mail passes authentication at the next server', async () => {
  const selfZone = { ...zone, 'TXT mail1._domainkey.example.com': [ours.dns], 'TXT example.com': ['v=spf1 ip4:198.51.100.5 -all'], 'TXT _dmarc.example.com': ['v=DMARC1; p=reject'] };
  const gmailDns = async (name: string, type: string) => {
    const f = (selfZone as Record<string, string[]>)[`${type} ${name}`];
    if (!f) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
    return f.map((t) => [t]);
  };
  const arrive = async (m: Record<string, any>, from: string) => {
    const { raw } = (await one(pool, 'SELECT raw FROM message_raw WHERE message_id = $1', [m.id]))!;
    const out = await buildForward(raw, { source: m.source, status: 'paid', rcptAddr: m.rcpt_addr, fromAddr: m.from_addr, fromName: m.from_name, authHeaders: m.auth_headers, dkimAligned: m.auth.dkimAligned, policy: m.auth.policy }, { key: ours.pem });
    return { text: out.toString(), auth: await checkAuth(out, { ip: '198.51.100.5', helo: 'mx.example.com', sender: bounceAddress(crypto.randomUUID()) }, from, null, gmailDns) };
  };
  const signed = await arrive(await mailFrom(), 'alice@friend.test');
  assert.equal(signed.auth.dmarc, 'pass');
  assert.match(signed.text, /^From: Alice <alice@friend\.test>/m);
  assert.match(signed.text, /^ARC-Seal:/m);
  // This domain enforces DMARC but does not sign, so From has to become ours.
  const unsigned = await arrive(await mailFrom({ from: 'zoë@spfonly.test'.replace('ë', 'e'), sign: false }), 'relay@example.com');
  assert.equal(unsigned.auth.dmarc, 'pass');
  assert.match(unsigned.text, /^From: "Alice \(zoe@spfonly\.test\) via AlgoMail" <relay@example\.com>/m);
  assert.match(unsigned.text, /^Reply-To: Alice <zoe@spfonly\.test>/m);
  const agent = await arrive((await one(pool, `SELECT * FROM messages WHERE source = 'x402' AND status = 'released' LIMIT 1`))!, 'send@example.com');
  assert.equal(agent.auth.dmarc, 'pass');
});
test('a bounce marks the delivery it belongs to', async () => {
  const job = (await one(pool, `INSERT INTO outbox (kind, rcpt, status) VALUES ('invite','x@y.test','sent') RETURNING id`))!;
  const body = 'Action: failed\r\nDiagnostic-Code: smtp; 550 5.1.1 unknown user\r\n';
  await mailFrom({ from: 'mailer-daemon@y.test', env: '', sign: false, to: bounceAddress(job.id), body }).catch(() => {});
  const row = (await one(pool, 'SELECT status, last_error FROM outbox WHERE id = $1', [job.id]))!;
  assert.equal(row.status, 'bounced');
  assert.match(row.last_error, /550 5\.1\.1/);
});

// ---- Portal and admin ---------------------------------------------------------------------------------------
test('roles, privacy and CSRF', async () => {
  const bobCookie = await signIn(bob);
  const adminCookie = await signIn(admin);
  const m = await mailFrom({ from: 'private@friend.test' });
  const held = await call('GET', `/api/me/messages/${m.id}`, undefined, bobCookie);
  assert.equal(held.body.body, null);
  assert.equal(JSON.stringify(held.body).includes('Secret body'), false);
  assert.equal((await call('GET', `/api/me/messages/${m.id}`, undefined, adminCookie)).status, 404, 'admins cannot open other people’s mail');
  assert.equal((await call('GET', '/api/admin/stats', undefined, bobCookie)).status, 403);
  assert.equal((await call('GET', '/api/admin/stats')).status, 401);
  assert.equal((await call('GET', '/api/admin/stats', undefined, adminCookie)).status, 200);
  assert.equal((await call('POST', `/api/me/messages/${m.id}/release`, {}, bobCookie, { origin: 'https://evil.test', host: 'mail.example.com' })).status, 403);
  assert.equal((await call('POST', `/api/me/messages/${m.id}/release`, {}, bobCookie, { origin: 'https://mail.example.com', host: 'mail.example.com' })).status, 200);
  assert.equal((await call('GET', `/api/me/messages/${m.id}`, undefined, bobCookie)).body.body.text.trim(), 'Secret body text');
});
test('moving the payment address needs the password and is logged', async () => {
  const cookie = await signIn(admin);
  const { settings } = (await call('GET', '/api/admin/settings', undefined, cookie)).body;
  const changed = { ...settings, payToAlgorand: payer.addr.toString() };
  assert.equal((await call('PUT', '/api/admin/settings', { settings: changed }, cookie)).status, 428);
  assert.equal((await call('PUT', '/api/admin/settings', { settings: changed, password: 'wrong' }, cookie)).status, 403);
  assert.equal((await call('PUT', '/api/admin/settings', { settings: { ...changed, payToAlgorand: 'NOTANADDRESS' }, password: 'a long test password' }, cookie)).status, 400);
  assert.equal((await call('PUT', '/api/admin/settings', { settings: changed, password: 'a long test password' }, cookie)).status, 200);
  assert.ok(await one(pool, `SELECT 1 FROM audit_log WHERE action = 'settings.changed' AND detail ? 'payToAlgorand'`));
  await assert.rejects(pool.query('DELETE FROM audit_log'), /append-only/);
  await call('PUT', '/api/admin/settings', { settings, password: 'a long test password' }, cookie);
});
test('every admin list, filter and form works', async () => {
  const cookie = await signIn(admin);
  for (const path of ['users', 'whitelist', 'messages', 'messages?status=held&q=friend', 'payments', 'payments?q=TX', 'settings', 'payment-check', 'audit?q=login', 'stats']) {
    assert.equal((await call('GET', `/api/admin/${path}`, undefined, cookie)).status, 200, path);
  }
  const u = { name: 'erin', deliveryMode: 'forward', forwardTo: 'erin@gmail.test', requirePayment: true };
  const created = await call('POST', '/api/admin/users', u, cookie);
  assert.match(created.body.link, /\/setup\//);
  assert.equal((await call('POST', '/api/admin/users', u, cookie)).status, 409);
  assert.equal((await call('POST', '/api/admin/users', { ...u, name: 'frank', forwardTo: 'x@example.com' }, cookie)).status, 400);
  assert.equal((await call('POST', '/api/admin/users', { ...u, name: 'bounce' }, cookie)).status, 400);
  assert.equal((await call('POST', `/api/admin/users/${created.body.id}/aliases`, { name: 'sales', bypass: true }, cookie)).status, 200);
  assert.equal((await call('PUT', `/api/admin/users/${created.body.id}`, { ...u, active: false }, cookie)).status, 200);
  assert.match(await decide({ recipient: 'erin@example.com' }), /^REJECT/);
  assert.equal((await call('POST', '/api/admin/assets', { network: NET, assetId: '123', symbol: 'TEST', decimals: 2, enabled: true, priceMode: 'fixed', fixedAmount: '10' }, cookie)).status, 200);
  const info = (await call('GET', '/api/public/info')).body;
  assert.ok(info.options.some((o: any) => o.symbol === 'TEST' && o.amount === '10'));
  assert.equal((await call('DELETE', `/api/admin/users/${created.body.id}`, { password: 'a long test password' }, cookie)).status, 200);
  for (const path of ['messages', 'messages?status=released&q=50%25', 'whitelist', 'prompts', 'payments']) {
    assert.equal((await call('GET', `/api/me/${path}`, undefined, await signIn(bob))).status, 200, path);
  }
});
test('invitations: the person picks an address, once, and names are protected', async () => {
  const cookie = await signIn(admin);
  const invite = async (b: object) => call('POST', '/api/admin/invitations', b, cookie);
  assert.equal((await invite({ email: 'nope' })).status, 400);
  assert.equal((await invite({ email: 'bob@example.com' })).status, 400, 'users here need no invitation');
  assert.equal((await invite({ email: 'kim@friend.test', name: 'bob' })).status, 409, 'a taken name cannot be kept');
  const kim = await invite({ email: 'Kim@Friend.test', message: 'Hi Kim,\nhere is your account.' });
  assert.equal(kim.status, 200);
  assert.equal((await invite({ email: 'kim@friend.test' })).status, 409, 'one open invitation per person');
  const token = (l: string) => l.split('/join/')[1]!;
  const t = token(kim.body.link);

  const mail = (await one(pool, `SELECT * FROM outbox WHERE kind = 'invitation' ORDER BY created_at DESC LIMIT 1`))!;
  assert.equal(mail.rcpt, 'kim@friend.test');
  const { invitationMail } = await import('../src/templates.js');
  const m = invitationMail(mail.data);
  assert.ok(m.text.includes(kim.body.link) && m.text.includes('> here is your account.'));
  assert.doesNotMatch(invitationMail({ ...mail.data, message: '<script>x</script>' }).html, /<script>/);

  const page = await call('GET', `/api/auth/join/${t}`);
  assert.equal(page.body.email, 'kim@friend.test');
  assert.equal(page.body.localPart, null);
  const check = async (n: string) => (await call('GET', `/api/auth/join/${t}/name?name=${n}`)).body.problem;
  assert.equal(await check('kim'), null);
  assert.match(await check('bob'), /taken/);
  assert.match(await check('postmaster'), /reserved/);
  assert.match(await check('admin'), /reserved/);
  assert.match(await check('-x'), /letters/);
  const kept = await invite({ email: 'lou@friend.test', name: 'lou' });
  assert.match(await check('lou'), /kept for somebody else/);

  assert.equal((await call('POST', `/api/auth/join/${t}`, { name: 'kim', password: 'short' })).status, 400);
  assert.equal((await call('POST', `/api/auth/join/${t}`, { name: 'bob', password: 'a long kim password' })).status, 409);
  const joined = await call('POST', `/api/auth/join/${t}`, { name: 'Kim', displayName: 'Kim K', password: 'a long kim password' });
  assert.equal(joined.status, 200);
  assert.equal(joined.body.address, 'kim@example.com');
  assert.match(String(joined.headers['set-cookie']), /session/i, 'signed in right away');
  const user = (await one(pool, `SELECT * FROM users WHERE local_part = 'kim'`))!;
  assert.ok(user.password_hash.startsWith('$argon2id$') && user.delivery_mode === 'local' && user.can_send && user.require_payment && user.role === 'user');
  assert.equal((await call('POST', `/api/auth/join/${t}`, { name: 'kim2', password: 'a long kim password' })).status, 404, 'the link works once');
  assert.equal((await call('GET', `/api/auth/join/${t}`)).status, 404);
  assert.equal((await call('POST', '/api/auth/login', { login: 'kim', password: 'a long kim password' })).status, 200);

  // The kept name is given even though people could not choose such a name; sending again replaces the link.
  const again = await call('POST', `/api/admin/invitations/${kept.body.id}/send`, {}, cookie);
  assert.equal((await call('GET', `/api/auth/join/${token(kept.body.link)}`)).status, 404, 'the old link stopped working');
  assert.equal((await call('POST', `/api/auth/join/${token(again.body.link)}`, { name: 'ignored', password: 'a long lou password' })).body.address, 'lou@example.com');

  const gone = await invite({ email: 'max@friend.test' });
  assert.equal((await call('DELETE', `/api/admin/invitations/${gone.body.id}`, undefined, cookie)).status, 200);
  assert.equal((await call('POST', `/api/auth/join/${token(gone.body.link)}`, { name: 'maxi', password: 'a long max password' })).status, 404);
  const list = (await call('GET', '/api/admin/invitations', undefined, cookie)).body.items;
  assert.deepEqual(list.map((i: any) => i.status).sort(), ['joined', 'joined', 'withdrawn']);
  assert.equal((await call('GET', '/api/admin/invitations', undefined, await signIn(bob))).status, 403);
  assert.equal((await call('POST', '/api/admin/invitations', { email: 'x@friend.test' })).status, 401);
});
test('a user sets an own price and account; payments go straight there', async () => {
  const pia = (await one(pool, `INSERT INTO users (local_part) VALUES ('pia') RETURNING id`))!.id;
  const cookie = await signIn(pia);
  const own = algosdk.generateAccount().addr.toString();
  const put = (b: object) => call('PUT', '/api/me/payment-settings', b, cookie);
  assert.equal((await put({ priceUsd: 0.001, payToAlgorand: '' })).status, 400, 'below the lowest price');
  assert.equal((await put({ priceUsd: 50, payToAlgorand: '' })).status, 400, 'above the highest price');
  assert.equal((await put({ priceUsd: null, payToAlgorand: 'NOTANADDRESS' })).status, 400);
  assert.equal((await put({ priceUsd: 0.1, payToAlgorand: own })).status, 428, 'moving the money needs the password');
  assert.equal((await put({ priceUsd: 0.1, payToAlgorand: own, password: 'wrong' })).status, 403);
  const refused = await put({ priceUsd: 0.1, payToAlgorand: own, password: 'a long test password' });
  assert.equal(refused.status, 400, 'an account that can receive nothing would leave senders without a link');
  assert.match(refused.body.message, /opted in to asset 10458941/);
  chain.accounts.set(own, { amount: 0, assets: [USDC] });
  const saved = await put({ priceUsd: 0.1, payToAlgorand: own, password: 'a long test password' });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.ready, [USDC]);
  assert.equal((await put({ priceUsd: 0.2, payToAlgorand: own })).status, 200, 'the price alone needs no password');
  const view = (await call('GET', '/api/me/payment-settings', undefined, cookie)).body;
  assert.deepEqual([view.priceUsd, view.payToAlgorand, view.assets.find((a: any) => a.assetId === USDC).ready], [0.2, own, true]);
  assert.ok(await one(pool, `SELECT 1 FROM audit_log WHERE action = 'user.payment_settings' AND detail->>'payToAlgorand' = $1`, [own]));

  // Mail to Pia: the link asks for her price, paid to her account, and only in what her account accepts.
  const m = await mailFrom({ from: `p${++serial}@friend.test`, to: 'pia@example.com' });
  assert.equal(m.status, 'held');
  const quotes = await quotesFor(pool, await getSettings(pool), m as any);
  assert.deepEqual(quotes.map((q) => [q.asset_id, q.amount, q.pay_to]), [[USDC, '200000', own]]);
  putOnChain({ note: `algomail:${m.id}`, amount: '200000', receiver: merchant });
  await watchPayments();
  assert.equal((await get(m.id))!.status, 'held', 'paying the server instead of Pia does not count');
  payFee(m.id);
  putOnChain({ note: `algomail:${m.id}`, amount: '200000', receiver: own });
  await watchPayments();
  assert.equal((await get(m.id))!.status, 'released');

  const agent = await call('POST', '/api/x402/send', { ...agentMail('to pia'), to: 'pia@example.com' });
  const required = decodePaymentRequiredHeader(agent.headers['payment-required'] as string) as any;
  assert.deepEqual(required.accepts.map((a: any) => [a.amount, a.payTo]), [['200000', own]]);

  // Switched off by the administrator: the server's account again, and users cannot change anything.
  const s = await getSettings(pool);
  await saveSettings(pool, { ...s, userPayments: false });
  const later = await mailFrom({ from: `p${++serial}@friend.test`, to: 'pia@example.com' });
  assert.ok((await quotesFor(pool, await getSettings(pool), later as any)).every((q) => q.pay_to === merchant));
  assert.equal((await put({ priceUsd: 0.3, payToAlgorand: '' })).status, 403);
  await saveSettings(pool, s);
  // Clearing the address needs the password too, and sends payments back to the server.
  assert.equal((await put({ priceUsd: null, payToAlgorand: '', password: 'a long test password' })).status, 200);
  const last = await mailFrom({ from: `p${++serial}@friend.test`, to: 'pia@example.com' });
  const back = await quotesFor(pool, await getSettings(pool), last as any);
  assert.ok(back.every((q) => q.pay_to === merchant) && back.find((q) => q.asset_id === USDC)!.amount === '50000');
});
test('the web form holds mail until it is paid, even from a whitelisted address', async () => {
  await addWhitelist(pool, { userId: null, pattern: 'vip@friend.test' });
  const r = await call('POST', '/api/public/send', { ...agentMail('From the form'), reply_to: 'vip@friend.test' });
  assert.equal(r.status, 200);
  assert.equal((await call('GET', `/api/public/pay/${r.body.token}`)).body.status, 'held');
  assert.equal((await call('POST', '/api/public/send', { ...agentMail('x'), to: 'nobody@example.com' })).status, 404);
  assert.equal((await call('POST', '/api/public/send', { ...agentMail('x'), website: 'http://spam' })).status, 422);
});

// ---- Sending --------------------------------------------------------------------------------------------------
async function userSends(o: { env?: string; from?: string; to?: string | string[]; headers?: string; subject?: string } = {}) {
  const env = o.env ?? 'lena@example.com';
  const raw = `${o.headers ?? ''}Received: from [192.168.1.5] (home.example [198.51.100.9])\r\nFrom: Lena <${o.from ?? env}>\r\nTo: x@friend.test\r\nBcc: hidden@friend.test\r\nSubject: ${o.subject ?? 'From Lena'}\r\n\r\nHi\r\n`;
  const client = createTransport({ host: '127.0.0.1', port: submitPort, secure: false, ignoreTLS: true, name: 'postfix' });
  await client.sendMail({ envelope: { from: env, to: o.to ?? 'x@friend.test' }, raw });
  return (await one(pool, 'SELECT * FROM sent_messages ORDER BY created_at DESC LIMIT 1'))!;
}
let lena = '';
test('a user sends: cleaned, queued once per recipient, and answers are free', async () => {
  lena = (await one(pool, `INSERT INTO users (local_part) VALUES ('lena') RETURNING id`))!.id;
  const sent = await userSends({ to: ['x@friend.test', 'y@friend.test', 'X@friend.test'] });
  const raw = (sent.raw as Buffer).toString();
  assert.doesNotMatch(raw, /Bcc|hidden|Received|198\.51/i);
  assert.match(raw, /Message-ID: <.+@example\.com>/);
  assert.match(raw, /\r\nDate: .+\+0000\r\n/);
  assert.deepEqual((await rows(pool, 'SELECT kind, rcpt FROM outbox WHERE sent_id = $1 ORDER BY rcpt', [sent.id])).map((r) => `${r.kind} ${r.rcpt}`), ['send x@friend.test', 'send y@friend.test']);
  const answer = await mailFrom({ from: 'x@friend.test', to: 'lena@example.com' });
  assert.deepEqual([answer.status, answer.release_reason], ['released', 'whitelist']);
  assert.equal((await one(pool, 'SELECT kind, rcpt FROM outbox WHERE message_id = $1', [answer.id]))!.kind, 'mailbox');
  assert.notEqual((await mailFrom({ from: 'x@friend.test', to: 'lena@example.com', sign: false })).status, 'released');
});
test('nobody can send as somebody else', async () => {
  await assert.rejects(userSends({ from: 'bob@example.com' }), /own addresses/);
  await assert.rejects(userSends({ from: 'ceo@bank.test' }), /own addresses/);
  await assert.rejects(userSends({ headers: 'From: Boss <bob@example.com>\r\n' }), /own addresses/);
  await assert.rejects(userSends({ env: 'nobody@example.com' }), /may not send/);
  await pool.query(`INSERT INTO aliases (local_part, user_id) VALUES ('sales', $1)`, [lena]);
  assert.equal((await userSends({ from: 'sales@example.com' })).from_addr, 'sales@example.com');
  const ask = (o: object) => decide({ recipient: 'a@b.test', sender: 'lena@example.com', sasl_username: 'lena', ...o });
  assert.equal(await ask({}), 'DUNNO');
  assert.equal(await ask({ sender: 'sales@example.com' }), 'DUNNO');
  assert.match(await ask({ sender: 'bob@example.com' }), /^REJECT/);
  assert.match(await ask({ sender: '' }), /^REJECT/);
  assert.match(await ask({ recipient: 'nobody@example.com' }), /^REJECT 5.1.1/);
  // Without a login the same question is about incoming mail, where foreign domains are refused.
  assert.match(await ask({ sasl_username: '' }), /^REJECT/);
  await pool.query('UPDATE users SET can_send = false WHERE id = $1', [lena]);
  assert.match(await ask({}), /may not send/);
  await assert.rejects(userSends(), /may not send/);
  await pool.query('UPDATE users SET can_send = true WHERE id = $1', [lena]);
});
test('mail between users is delivered at once and costs nothing', async () => {
  await userSends({ to: ['bob@example.com'], subject: 'Internal' });
  const m = (await one(pool, `SELECT * FROM messages WHERE subject = 'Internal'`))!;
  assert.deepEqual([m.status, m.source, m.auth_ok], ['released', 'internal', true]);
  await assert.rejects(userSends({ to: 'nobody@example.com' }), /no mailbox/);
});
// ---- Filter rules (Sieve in Dovecot) ------------------------------------------------------------------------
/** What Dovecot sends when a rule of `via` redirects: the mailbox copy, with its own fields on top. */
async function ruleRedirects(m: Record<string, any>, via: string, to: string, ref = signId('ref', m.id)) {
  const { raw } = (await one(pool, 'SELECT raw FROM message_raw WHERE message_id = $1', [m.id]))!;
  const copy = Buffer.concat([Buffer.from(`X-Sieve: Pigeonhole Sieve\r\nX-Sieve-Redirected-From: ${via}\r\nReturn-Path: <x@y.test>\r\nX-AlgoMail-Ref: ${ref}\r\n`), raw]);
  const client = createTransport({ host: '127.0.0.1', port: redirectPort, secure: false, ignoreTLS: true, name: 'dovecot' });
  return client.sendMail({ envelope: { from: via, to }, raw: copy });
}
const deliveries = async (id: string) => (await rows(pool, `SELECT kind, rcpt, data FROM outbox WHERE message_id = $1 AND kind IN ('mailbox','forward') ORDER BY created_at, rcpt`, [id]));
test('a filter rule forwards mail its mailbox received, once per address, and nothing else', async () => {
  const carl = (await one(pool, `INSERT INTO users (local_part, require_payment) VALUES ('carl', false) RETURNING id`))!.id;
  await pool.query(`INSERT INTO users (local_part, require_payment) VALUES ('dora', false)`);
  const m = await mailFrom({ to: 'carl@example.com', subject: 'Invoice 42' });
  assert.equal(m.status, 'released');
  const job = (await one(pool, `SELECT id FROM outbox WHERE message_id = $1 AND kind = 'mailbox'`, [m.id]))!;
  await pool.query(`UPDATE outbox SET status = 'sent' WHERE id = $1`, [job.id]);

  await ruleRedirects(m, 'carl@example.com', 'books@accountant.test');
  await ruleRedirects(m, 'carl@example.com', 'Books@Accountant.test');
  // To a colleague here: into her mailbox. Her own rule cannot send it back, but can pass it on.
  await ruleRedirects(m, 'carl@example.com', 'dora@example.com');
  await ruleRedirects(m, 'dora@example.com', 'carl@example.com');
  await ruleRedirects(m, 'dora@example.com', 'dora@home.test');
  assert.deepEqual((await deliveries(m.id)).map((d) => `${d.kind} ${d.rcpt} ${d.data.via ?? ''}`), [
    'mailbox carl@example.com ', 'forward books@accountant.test carl@example.com', 'mailbox dora@example.com carl@example.com', 'forward dora@home.test dora@example.com',
  ]);

  // Only the mailbox that got the message, only with a genuine reference.
  await assert.rejects(ruleRedirects(m, 'root1@example.com', 'thief@evil.test'), /not delivered to this mailbox/);
  await assert.rejects(ruleRedirects(m, 'carl@example.com', 'thief@evil.test', signId('pay', m.id)), /Only mail that this server delivered/);
  await assert.rejects(ruleRedirects(m, 'carl@example.com', 'thief@evil.test', 'nonsense'), /Only mail that this server delivered/);
  await assert.rejects(ruleRedirects(m, 'carl@example.com', 'nobody@example.com'), /no mailbox/);
  // Outside is sending: it needs the right to send, and counts toward the daily limit.
  await pool.query('UPDATE users SET can_send = false WHERE id = $1', [carl]);
  await assert.rejects(ruleRedirects(m, 'carl@example.com', 'other@accountant.test'), /may not send/);
  await pool.query('UPDATE users SET can_send = true WHERE id = $1', [carl]);
  const s = await getSettings(pool);
  await saveSettings(pool, { ...s, sendPerUserPerDay: 1 });
  await assert.rejects(ruleRedirects(m, 'carl@example.com', 'other@accountant.test'), /limit of 1/);
  await saveSettings(pool, s);
  assert.equal((await deliveries(m.id)).length, 4);

  // What goes out is built from the stored original; a loop comes back to the mailbox whose rule forwarded.
  const fwd = (await one(pool, `SELECT data FROM outbox WHERE message_id = $1 AND rcpt = 'dora@home.test'`, [m.id]))!;
  const out = (await buildForward((await one(pool, 'SELECT raw FROM message_raw WHERE message_id = $1', [m.id]))!.raw,
    { source: m.source, status: m.release_reason, rcptAddr: fwd.data.via, fromAddr: m.from_addr, fromName: m.from_name, authHeaders: m.auth_headers, dkimAligned: m.auth.dkimAligned, policy: m.auth.policy }, { key: ours.pem })).toString();
  assert.match(out, /^X-AlgoMail-Loop: dora@example\.com\r\n/);
  assert.doesNotMatch(out, /X-Sieve|X-AlgoMail-Ref/);
  assert.equal((await mailFrom({ to: 'dora@example.com', headers: 'X-AlgoMail-Loop: dora@example.com\r\n' })).status, 'blocked');
});
test('an automatic reply does not whitelist anybody; the daily limit holds', async () => {
  await userSends({ to: 'spammer@friend.test', headers: 'Auto-Submitted: auto-replied\r\n' });
  assert.equal(await one(pool, `SELECT 1 FROM whitelist WHERE value = 'spammer@friend.test'`), undefined);
  const s = await getSettings(pool);
  await saveSettings(pool, { ...s, sendPerUserPerDay: 3 });
  await assert.rejects(userSends(), /limit of 3/);
  await saveSettings(pool, s);
});
test('a bounce of sent mail is reported in the sender\'s mailbox, once', async () => {
  const sent = await userSends({ subject: 'Will fail' });
  const job = (await one(pool, `UPDATE outbox SET status = 'sent' WHERE sent_id = $1 RETURNING id`, [sent.id]))!;
  const bounce = (action: string) => mailFrom({ from: 'mailer-daemon@friend.test', env: '', sign: false, to: bounceAddress(job.id), body: `Action: ${action}\r\nDiagnostic-Code: smtp; 550 no such person` });
  await bounce('delayed'); await bounce('failed'); await bounce('failed');
  const notes = await rows(pool, `SELECT m.subject, m.status, r.raw FROM messages m JOIN message_raw r ON r.message_id = m.id WHERE m.user_id = $1 AND m.from_addr = 'mailer-daemon@example.com' ORDER BY m.received_at`, [lena]);
  assert.deepEqual(notes.map((n) => `${n.status} ${n.subject}`), ['released Delayed: Will fail', 'released Not delivered: Will fail']);
  assert.match(notes[1]!.raw.toString(), /550 no such person/);
});
test('a user is reminded of held mail as often as they chose, or never', async () => {
  const rita = (await one(pool, `INSERT INTO users (local_part) VALUES ('rita') RETURNING id`))!.id;
  const cookie = await signIn(rita);
  const set = (days: unknown) => call('PUT', '/api/me/held-reminder', { days } as object, cookie);
  const reminders = () => rows(pool, `SELECT m.subject, m.status, r.raw FROM messages m JOIN message_raw r ON r.message_id = m.id WHERE m.user_id = $1 AND m.source = 'internal' ORDER BY m.received_at`, [rita]);
  const passDays = (n: number) => pool.query('UPDATE users SET held_reminded_at = held_reminded_at - make_interval(days => $2) WHERE id = $1', [rita, n]);
  const first = await mailFrom({ from: `r${++serial}@friend.test`, to: 'rita@example.com', subject: 'Offer <b>one</b>' });
  assert.equal(first.status, 'held');
  assert.equal(await sendHeldReminders(), 0, 'off until the user turns it on');
  for (const bad of [0, 31, 1.5, 'x']) assert.equal((await set(bad)).status, 400);
  assert.equal((await call('PUT', '/api/me/held-reminder', { days: 3 })).status, 401);
  assert.equal((await set(3)).status, 200);
  assert.equal((await call('GET', '/api/auth/me', undefined, cookie)).body.user.heldReminderDays, 3);

  assert.equal(await sendHeldReminders(), 1);
  assert.equal(await sendHeldReminders(), 0, 'not again before the time is up');
  const [one1] = await reminders();
  assert.deepEqual([one1!.subject, one1!.status], ['You have 1 email held waiting for payment', 'released']);

  const second = await mailFrom({ from: `r${++serial}@friend.test`, to: 'rita@example.com', subject: 'Offer two' });
  await passDays(2);
  assert.equal(await sendHeldReminders(), 0);
  await passDays(1);
  assert.equal(await sendHeldReminders(), 1);
  const latest = (await reminders()).at(-1)!;
  assert.equal(latest.subject, 'You have 2 emails held waiting for payment');
  const parsed = await parseMail(latest.raw);
  assert.match(parsed.text, /Offer <b>one<\/b>/);
  assert.match(parsed.text, /Offer two/);
  assert.match(parsed.html, /Offer &lt;b&gt;one/, 'a subject cannot bring its own HTML');

  await passDays(3);
  assert.equal((await set(null)).status, 200);
  assert.equal(await sendHeldReminders(), 0, 'never means never');
  await set(1);
  for (const m of [first, second]) await call('POST', `/api/me/messages/${m.id}/delete`, {}, cookie);
  assert.equal(await sendHeldReminders(), 0, 'nothing is held any more');
});
test('a reminder waits for the hour the user picked, in their time zone', async () => {
  const hugo = (await one(pool, `INSERT INTO users (local_part) VALUES ('hugo') RETURNING id`))!.id;
  const cookie = await signIn(hugo);
  const set = (b: object) => call('PUT', '/api/me/held-reminder', b, cookie);
  const zone = 'Asia/Tokyo';
  const hour = (await one(pool, 'SELECT extract(hour FROM now() AT TIME ZONE $1)::int AS h', [zone]))!.h as number;
  assert.equal((await mailFrom({ from: `h${++serial}@friend.test`, to: 'hugo@example.com' })).status, 'held');
  for (const bad of [{ hour: 24, timeZone: zone }, { hour }, { hour, timeZone: 'Mars/Base' }]) assert.equal((await set({ days: 2, ...bad })).status, 400);

  assert.equal((await set({ days: 2, hour: (hour + 2) % 24, timeZone: zone })).status, 200);
  assert.equal(await sendHeldReminders(), 0, 'not at another hour, even for the first one');
  assert.equal((await set({ days: 2, hour, timeZone: 'Asia/Kolkata' })).status, 200);
  assert.equal(await sendHeldReminders(), 0, 'the same hour in another zone is another time');
  assert.equal((await set({ days: 2, hour, timeZone: zone })).status, 200);
  const { user } = (await call('GET', '/api/auth/me', undefined, cookie)).body;
  assert.deepEqual([user.heldReminderDays, user.heldReminderHour, user.heldReminderTimeZone], [2, hour, zone]);
  assert.equal(await sendHeldReminders(), 1);
  assert.equal(await sendHeldReminders(), 0, 'once in that hour');

  // Days count by the calendar: a reminder sent late in the hour does not push the next one to a later hour.
  const lastSent = (daysAgo: number) => pool.query(
    `UPDATE users SET held_reminded_at = (date_trunc('hour', now() AT TIME ZONE $2) - make_interval(days => $3) + interval '59 minutes') AT TIME ZONE $2 WHERE id = $1`, [hugo, zone, daysAgo]);
  await lastSent(1);
  assert.equal(await sendHeldReminders(), 0);
  await lastSent(2);
  assert.equal(await sendHeldReminders(), 1);
});
test('several held messages at once: deliver, delete, whitelist, and only your own', async () => {
  const nora = (await one(pool, `INSERT INTO users (local_part) VALUES ('nora') RETURNING id`))!.id;
  const cookie = await signIn(nora);
  const bulk = (action: string, ids: string[], as = cookie, scope = 'me') => call('POST', `/api/${scope}/messages/bulk`, { action, ids }, as);
  const senders = Array.from({ length: 6 }, () => `n${++serial}@friend.test`);
  const ids: string[] = [];
  for (const from of senders) ids.push((await mailFrom({ from, to: 'nora@example.com' })).id);
  const state = async () => (await rows(pool, 'SELECT id, status FROM messages WHERE id = ANY($1::uuid[])', [ids])).sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)).map((r) => r.status);

  for (const bad of [[], ['x'], Array.from({ length: 51 }, () => crypto.randomUUID())]) assert.equal((await bulk('delete', bad)).status, 400);
  assert.equal((await call('POST', '/api/me/messages/bulk', { action: 'delete', ids })).status, 401);
  assert.equal((await bulk('delete', ids, await signIn(bob))).body.changed, 0, 'somebody else\'s mail is not touched');
  assert.equal((await bulk('delete', ids, cookie, 'admin')).status, 403);

  assert.deepEqual((await bulk('release', [ids[0]!, ids[1]!, ids[0]!])).body, { changed: 2 });
  assert.equal((await rows(pool, `SELECT 1 FROM outbox WHERE message_id = ANY($1::uuid[]) AND kind = 'mailbox'`, [ids])).length, 2, 'each is delivered once');
  assert.deepEqual((await bulk('delete', [ids[1]!, ids[2]!])).body, { changed: 1 }, 'delivered mail is left alone');
  assert.deepEqual((await bulk('whitelist', [ids[2]!, ids[3]!, ids[4]!])).body, { changed: 2, released: 2 }, 'a deleted message does not count');
  assert.deepEqual((await bulk('whitelist', [ids[3]!])).body, { changed: 0, released: 0 });
  assert.deepEqual(await state(), ['released', 'released', 'deleted', 'released', 'released', 'held']);
  assert.deepEqual((await bulk('delete', ids, await signIn(admin), 'admin')).body, { changed: 1 });
  assert.equal((await rows(pool, `SELECT 1 FROM audit_log WHERE action = 'message.deleted' AND target = ANY($1::text[])`, [ids])).length, 2);
});
test('a deleted user leaves a note for the mailbox server', async () => {
  await pool.query('DELETE FROM users WHERE id = $1', [lena]);
  assert.ok(await one(pool, 'SELECT 1 FROM deleted_mailboxes WHERE id = $1', [lena]));
  assert.equal(await one(pool, 'SELECT 1 FROM mailboxes WHERE id = $1', [lena]), undefined);
});
