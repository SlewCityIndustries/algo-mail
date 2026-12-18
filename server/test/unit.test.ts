import './env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assetAmount, emailPriceUsd, formatAtomic, toScaled, type Asset } from '../src/pricing.js';
import { parseAddress } from '../src/address.js';
import { bounceAddress, checkPassword, hashPassword, readBounceAddress, readSignedId, signId } from '../src/crypto.js';
import { parsePattern } from '../src/whitelist.js';
import { messageIdFromNote, sameNetwork } from '../src/algorand.js';
import { settingsSchema } from '../src/settings.js';
import { scoreMail } from '../src/spam.js';
import { HourlyLimit } from '../src/policy.js';
import { safeHtml } from '../src/http/user.js';
import { clean, compose, parseMail } from '../src/mime.js';

const asset = (a: Partial<Asset>): Asset => ({
  id: 1, network: 'algorand:x', asset_id: '1', symbol: 'T', decimals: 6, enabled: true, price_mode: 'usd', rate_source: 'manual',
  usd_rate: '1', rate_at: null, fixed_amount: null, extra: {}, ...a,
});

test('amounts are exact and round up', () => {
  assert.equal(toScaled('0.05', 6), 50_000n);
  assert.equal(toScaled(0.05, 6), 50_000n);
  assert.equal(toScaled('0.0000001', 6), 1n);
  assert.throws(() => toScaled('-1', 6));
  assert.throws(() => toScaled('1e5', 6));
  assert.equal(formatAtomic(50_000n, 6), '0.05');
  assert.equal(formatAtomic(12_000_000n, 6), '12');
  assert.equal(formatAtomic(7n, 0), '7');
  assert.equal(assetAmount(asset({}), 0.05, 0.05), 50_000n);
  assert.equal(assetAmount(asset({ usd_rate: '0.10554' }), 0.05, 0.05), 473_755n);
  assert.equal(assetAmount(asset({ decimals: 0, usd_rate: '3' }), 0.05, 0.05), 1n);
});
test('fixed token prices scale with per-user prices and surcharges', () => {
  const fixed = asset({ price_mode: 'fixed', fixed_amount: '2.5', usd_rate: null });
  assert.equal(assetAmount(fixed, 0.05, 0.05), 2_500_000n);
  assert.equal(assetAmount(fixed, 0.15, 0.05), 7_500_000n);
});
test('an asset with an old or missing market rate is not offered', () => {
  const now = Date.now();
  const live = (age: number) => asset({ rate_source: 'coinbase', usd_rate: '0.1', rate_at: new Date(now - age) });
  assert.equal(assetAmount(live(3600_000), 0.05, 0.05, now), 500_000n);
  assert.equal(assetAmount(live(25 * 3600_000), 0.05, 0.05, now), null);
  assert.equal(assetAmount(asset({ rate_source: 'coinbase', usd_rate: null }), 0.05, 0.05, now), null);
});
test('dynamic pricing', () => {
  const s = settingsSchema.parse({ dynamicPricing: true });
  assert.equal(emailPriceUsd(s, { price_usd: null }, { size: 100, spamScore: 0 }), 0.05);
  assert.equal(emailPriceUsd(s, { price_usd: null }, { size: 3 * 1048576, spamScore: 0 }), 0.08);
  assert.equal(emailPriceUsd(s, { price_usd: '1' }, { size: 100, spamScore: 3 }), 3);
  assert.equal(emailPriceUsd(s, { price_usd: '0' }, { size: 9e6, spamScore: 9 }), 0);
});
test('addresses that could smuggle headers or recipients are refused', () => {
  assert.equal(parseAddress(' Alice@Example.COM ')?.address, 'alice@example.com');
  for (const bad of ['a@b', 'a b@example.com', 'a@example.com\r\nBcc: x@y.com', 'a,b@example.com', '<a@example.com>', '"a b"@example.com', '@example.com', 'a@-x.com', 'a..b@example.com']) {
    assert.equal(parseAddress(bad), null, bad);
  }
});
test('whitelist patterns', () => {
  assert.deepEqual(parsePattern('Bob@Example.com'), { kind: 'address', value: 'bob@example.com', subdomains: false });
  assert.deepEqual(parsePattern('@example.com'), { kind: 'domain', value: 'example.com', subdomains: false });
  assert.deepEqual(parsePattern('*.example.com'), { kind: 'domain', value: 'example.com', subdomains: true });
  assert.equal(parsePattern('com'), null);
  assert.equal(parsePattern('%'), null);
});
test('link tokens and bounce addresses cannot be forged or reused for another purpose', () => {
  const id = crypto.randomUUID();
  const token = signId('pay', id);
  assert.equal(readSignedId('pay', token), id);
  assert.equal(readSignedId('whitelist', token), null);
  assert.equal(readSignedId('pay', `${token.slice(0, -2)}AA`), null);
  assert.equal(readSignedId('pay', ''), null);
  const local = bounceAddress(id).split('@')[0]!;
  assert.ok(local.length <= 64);
  assert.equal(readBounceAddress(local.toUpperCase()), id);
  assert.equal(readBounceAddress(`bounce+${id.replaceAll('-', '')}${'0'.repeat(16)}`), null);
});
test('passwords', async () => {
  const hash = await hashPassword('correct horse battery');
  assert.equal(await checkPassword('correct horse battery', hash), true);
  assert.equal(await checkPassword('wrong', hash), false);
  assert.equal(await checkPassword('', null), false);
});
test('payment notes and network ids', () => {
  const id = crypto.randomUUID();
  assert.equal(messageIdFromNote(`algomail:${id}`), id);
  assert.equal(messageIdFromNote(`algomail:${id} `), null);
  assert.equal(messageIdFromNote("algomail:' OR 1=1"), null);
  assert.ok(sameNetwork('algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=', 'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k'));
  assert.ok(!sameNetwork('algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k', 'algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe'));
  assert.ok(!sameNetwork('eip155:8453', 'eip155:84532'));
});
test('spam rules', () => {
  const base = { subject: 'Lunch', text: 'Shall we meet?', html: '', fromAddr: 'a@example.com', fromName: 'A', replyTo: '', attachments: [] };
  assert.equal(scoreMail(base, { ok: true, spf: 'pass', dmarc: 'pass' }).score, 0);
  assert.ok(scoreMail({ ...base, attachments: [{ name: 'invoice.pdf.exe', type: 'x', size: 1 }] }).score >= 8);
  assert.ok(scoreMail({ ...base, fromAddr: 'ceo@example.com' }, { ok: false, spf: 'fail', dmarc: 'fail' }).score >= 8);
});
test('hourly limit resets with the window', () => {
  const l = new HourlyLimit();
  assert.deepEqual([1, 2, 3].map(() => l.over('k', 2, 0)), [false, false, true]);
  assert.equal(l.over('k', 2, 3600_000), false);
});
test('email HTML loses scripts, remote images and unsafe links', () => {
  const out = safeHtml(`<p onclick="x()">Hi</p><script>alert(1)</script><img src="https://t.example/p.gif" alt="pic"><a href="javascript:x()">a</a>
    <a href="https://ok.example">b</a><iframe src="https://x"></iframe><svg><a xlink:href="javascript:1">s</a></svg><form action="https://x"><input name="p"></form>
    <p style="position:fixed;background:url(https://t.example);color:red">c</p>`);
  assert.doesNotMatch(out, /script|onclick|t\.example|iframe|<form|<input|position|url\(/i);
  assert.match(out, /alt="pic"/);
  assert.match(out, /target="_blank" rel="noopener noreferrer nofollow" href="https:\/\/ok\.example"/);
  assert.match(out, /color:red/);
});
test('composed mail keeps hostile input inside its header', async () => {
  const raw = await compose({ from: { name: clean('Eve\r\nBcc: all@example.com', 100), address: 'send@example.com' }, to: 'bob@example.com', subject: 'Hi\r\nX-Evil: 1', text: 'body' });
  assert.doesNotMatch(raw.toString(), /^(Bcc|X-Evil):/im);
  assert.equal((await parseMail(raw)).fromAddr, 'send@example.com');
});
