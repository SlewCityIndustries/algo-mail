// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actor, HttpError, must, requireAdmin, uuidParam } from './app.js';
import { confirmPassword } from './auth.js';
import { like, MESSAGE_LIST, pageQuery, PAGE_SIZE, presentPayment, whitelistInput } from './user.js';
import { config } from '../config.js';
import { createInvite } from '../accounts.js';
import { nameProblem, sendInvitation } from '../invitations.js';
import { randomToken, sha256 } from '../crypto.js';
import { audit, one, pool, rows, tx } from '../db.js';
import { parseAddress, RESERVED, USER_NAME } from '../address.js';
import { addWhitelist } from '../whitelist.js';
import { bulkIds, bulkWaiting, queueDelivery, releaseMessage } from '../messages.js';
import { algorandCaip2, getSettings, saveSettings, settingsSchema } from '../settings.js';
import { checkReceiver, sameNetwork } from '../algorand.js';
import { supportedKinds } from '../x402.js';

const name = z.string().trim().toLowerCase().regex(USER_NAME, 'may use letters, digits, dots, dashes and underscores')
  .refine((n) => !RESERVED.has(n), 'is reserved for the system');
const userInput = z.object({
  displayName: z.string().trim().max(100).default(''),
  role: z.enum(['user', 'admin']).default('user'),
  deliveryMode: z.enum(['local', 'forward']),
  forwardTo: z.string().trim().max(254).nullable().default(null),
  active: z.boolean().default(true),
  requirePayment: z.boolean().default(true),
  priceUsd: z.number().min(0).max(1000).nullable().default(null),
  canSend: z.boolean().default(true),
}).transform((u, ctx) => {
  const forward = u.forwardTo ? parseAddress(u.forwardTo) : null;
  if (u.forwardTo && !forward) ctx.addIssue({ code: 'custom', path: ['forwardTo'], message: 'is not a valid email address' });
  if (u.deliveryMode === 'forward' && !u.forwardTo) ctx.addIssue({ code: 'custom', path: ['forwardTo'], message: 'is needed for forwarding' });
  // Forwarding to ourselves would loop.
  if (forward?.domain === config.domain) ctx.addIssue({ code: 'custom', path: ['forwardTo'], message: `must be outside ${config.domain}` });
  return { ...u, forwardTo: forward?.address ?? null };
});
const assetInput = z.object({
  network: z.string().regex(/^(algorand:[A-Za-z0-9+/_-]{32}|eip155:\d+)$/, 'must be a CAIP-2 id such as eip155:8453'),
  assetId: z.string().trim().regex(/^(\d{1,20}|0x[0-9a-fA-F]{40})$/, 'must be an ASA id, or an EVM contract address'),
  symbol: z.string().trim().regex(/^[A-Za-z0-9$._-]{1,12}$/, 'must be 1 to 12 letters or digits'),
  decimals: z.number().int().min(0).max(19),
  enabled: z.boolean(),
  priceMode: z.enum(['usd', 'fixed']),
  rateSource: z.enum(['manual', 'coinbase']).default('manual'),
  usdRate: z.string().regex(/^\d+(\.\d{1,12})?$/, 'must be a positive number').nullable().default(null),
  fixedAmount: z.string().regex(/^\d+(\.\d{1,19})?$/, 'must be a positive number').nullable().default(null),
  extra: z.record(z.string(), z.unknown()).default({}),
}).refine((a) => a.priceMode !== 'fixed' || Number(a.fixedAmount) > 0, { path: ['fixedAmount'], message: 'is needed for a fixed price' })
  .refine((a) => a.priceMode !== 'usd' || a.rateSource === 'coinbase' || Number(a.usdRate) > 0, { path: ['usdRate'], message: 'is needed for a USD price' });
const idParam = z.object({ id: z.coerce.number().int() });

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAdmin);

  // ---- Overview -------------------------------------------------------------------------------------------
  app.get('/api/admin/stats', async () => {
    const [totals, days, revenue, revenueDays, counters, queue] = await Promise.all([
      one(pool, `SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'held')::int AS held, count(*) FILTER (WHERE status = 'settling')::int AS settling,
          count(*) FILTER (WHERE received_at > now() - interval '30 days')::int AS received30,
          count(*) FILTER (WHERE status = 'released' AND released_at > now() - interval '30 days')::int AS delivered30,
          count(*) FILTER (WHERE status = 'blocked' AND received_at > now() - interval '30 days')::int AS blocked30 FROM messages`),
      rows(pool, `SELECT to_char(d, 'YYYY-MM-DD') AS day,
          count(m.id) FILTER (WHERE m.status = 'released' AND m.release_reason = 'paid')::int AS paid,
          count(m.id) FILTER (WHERE m.status = 'released' AND m.release_reason <> 'paid')::int AS other,
          count(m.id) FILTER (WHERE m.status IN ('held','expired','settling'))::int AS unpaid,
          count(m.id) FILTER (WHERE m.status = 'blocked')::int AS blocked
        FROM generate_series(current_date - 29, current_date, interval '1 day') d
        LEFT JOIN messages m ON m.received_at >= d AND m.received_at < d + interval '1 day' GROUP BY d ORDER BY d`),
      rows(pool, `SELECT symbol, network, decimals, sum(amount)::text AS amount, sum(amount_usd)::float AS usd, count(*)::int AS n
        FROM payments WHERE status = 'confirmed' GROUP BY symbol, network, decimals ORDER BY n DESC`),
      one(pool, `SELECT COALESCE(sum(amount_usd), 0)::float AS usd, count(*)::int AS n FROM payments WHERE status = 'confirmed' AND created_at > now() - interval '30 days'`),
      rows(pool, `SELECT key, sum(n)::int AS n FROM counters WHERE day > current_date - 30 GROUP BY key`),
      one(pool, `SELECT count(*) FILTER (WHERE status = 'queued')::int AS queued, count(*) FILTER (WHERE status = 'failed' AND created_at > now() - interval '7 days')::int AS failed,
          count(*) FILTER (WHERE status = 'bounced' AND created_at > now() - interval '7 days')::int AS bounced FROM outbox`),
    ]);
    return { totals, days, revenue, revenue30: revenueDays, counters: Object.fromEntries(counters.map((c) => [c.key, c.n])), queue };
  });

  // ---- Users ----------------------------------------------------------------------------------------------
  app.get('/api/admin/users', async () => ({
    domain: config.domain,
    items: await rows(pool,
      `SELECT u.id, u.local_part, u.display_name, u.role, u.delivery_mode, u.forward_to, u.active, u.require_payment, u.can_send, u.price_usd::float, u.pay_to_algorand,
              u.created_at, u.password_hash IS NOT NULL AS has_password,
              (SELECT count(*)::int FROM messages m WHERE m.user_id = u.id AND m.status = 'held') AS held,
              COALESCE((SELECT json_agg(json_build_object('name', a.local_part, 'bypass', a.bypass_payment) ORDER BY a.local_part)
                        FROM aliases a WHERE a.user_id = u.id), '[]') AS aliases
         FROM users u ORDER BY u.local_part`),
  }));
  app.post('/api/admin/users', async (req) => {
    const localPart = z.object({ name }).parse(req.body).name;
    const u = userInput.parse(req.body);
    return tx(async (c) => {
      if (await one(c, 'SELECT 1 FROM aliases WHERE local_part = $1', [localPart])) throw new HttpError(409, `${localPart} is already an alias`);
      const row = (await one(c,
        `INSERT INTO users (local_part, display_name, role, delivery_mode, forward_to, active, require_payment, price_usd, can_send)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [localPart, u.displayName, u.role, u.deliveryMode, u.forwardTo, u.active, u.requirePayment, u.priceUsd, u.canSend]))!;
      const link = await createInvite(c, row.id);
      if (u.forwardTo) await c.query(`INSERT INTO outbox (kind, rcpt, data) VALUES ('invite', $1, $2)`, [u.forwardTo, JSON.stringify({ localPart, link })]);
      await audit(c, actor(req), 'user.created', localPart, { ...u }, req.ip);
      return { id: row.id, link, mailed: !!u.forwardTo };
    });
  });
  app.put('/api/admin/users/:id', async (req) => {
    const id = uuidParam(req);
    const u = userInput.parse(req.body);
    if (id === req.user!.id && (!u.active || u.role !== 'admin')) throw new HttpError(409, 'You cannot lock yourself out. Let another administrator do this');
    return tx(async (c) => {
      const row = must(await one(c,
        `UPDATE users SET display_name=$2, role=$3, delivery_mode=$4, forward_to=$5, active=$6, require_payment=$7, price_usd=$8, can_send=$9 WHERE id=$1 RETURNING local_part`,
        [id, u.displayName, u.role, u.deliveryMode, u.forwardTo, u.active, u.requirePayment, u.priceUsd, u.canSend]));
      if (!u.active) await c.query('DELETE FROM sessions WHERE user_id = $1', [id]);
      await audit(c, actor(req), 'user.updated', row.local_part, { ...u }, req.ip);
      return { ok: true };
    });
  });
  app.post('/api/admin/users/:id/invite', async (req) => tx(async (c) => {
    const u = must(await one(c, 'SELECT id, local_part FROM users WHERE id = $1 AND active', [uuidParam(req)]));
    await audit(c, actor(req), 'user.password_link', u.local_part, {}, req.ip);
    return { link: await createInvite(c, u.id) };
  }));
  // ---- Invitations ----------------------------------------------------------------------------------------
  app.get('/api/admin/invitations', async () => ({
    domain: config.domain,
    items: await rows(pool,
      `SELECT i.id, i.email, i.local_part, i.message, i.created_at, i.expires_at, i.used_at, i.withdrawn_at,
              b.local_part AS invited_by, u.local_part AS joined_as,
              CASE WHEN i.used_at IS NOT NULL THEN 'joined' WHEN i.withdrawn_at IS NOT NULL THEN 'withdrawn'
                   WHEN i.expires_at < now() THEN 'expired' ELSE 'waiting' END AS status
         FROM invitations i LEFT JOIN users b ON b.id = i.invited_by LEFT JOIN users u ON u.id = i.user_id
        ORDER BY i.created_at DESC LIMIT 500`),
  }));
  app.post('/api/admin/invitations', async (req) => {
    const b = z.object({
      email: z.string().trim().max(254),
      name: z.string().trim().toLowerCase().max(64).nullable().default(null).transform((n) => n || null),
      message: z.string().trim().max(1000).default(''),
    }).parse(req.body);
    const email = parseAddress(b.email);
    if (!email) throw new HttpError(400, 'The email address is not valid');
    if (email.domain === config.domain) throw new HttpError(400, `${email.address} already has an address here`);
    return tx(async (c) => {
      if (await one(c, `SELECT 1 FROM invitations WHERE lower(email) = $1 AND used_at IS NULL AND withdrawn_at IS NULL AND expires_at > now()`, [email.address])) {
        throw new HttpError(409, `${email.address} already has an invitation. Use "Send again" in the list`);
      }
      const problem = b.name && await nameProblem(c, b.name);
      if (problem) throw new HttpError(409, `${b.name}@${config.domain}: ${problem}`);
      const row = (await one(c,
        `INSERT INTO invitations (token_hash, email, local_part, message, invited_by, expires_at) VALUES ($1,$2,$3,$4,$5, now()) RETURNING id`,
        [sha256(randomToken()), email.address, b.name, b.message, req.user!.id]))!;
      const link = await sendInvitation(c, row.id, req.user!);
      await audit(c, actor(req), 'invitation.sent', email.address, { name: b.name }, req.ip);
      return { id: row.id, link, email: email.address };
    });
  });
  app.post('/api/admin/invitations/:id/send', async (req) => tx(async (c) => {
    const i = must(await one(c, 'SELECT id, email, local_part FROM invitations WHERE id = $1 AND used_at IS NULL FOR UPDATE', [uuidParam(req)]),
      'This invitation was already used');
    const problem = i.local_part && await nameProblem(c, i.local_part, { except: i.id });
    if (problem) throw new HttpError(409, `${i.local_part}@${config.domain}: ${problem}. Withdraw this invitation and send a new one`);
    const link = await sendInvitation(c, i.id, req.user!);
    await audit(c, actor(req), 'invitation.sent_again', i.email, {}, req.ip);
    return { link, email: i.email };
  }));
  app.delete('/api/admin/invitations/:id', async (req) => {
    const i = must(await one(pool, 'UPDATE invitations SET withdrawn_at = now() WHERE id = $1 AND used_at IS NULL RETURNING email', [uuidParam(req)]),
      'This invitation was already used');
    await audit(pool, actor(req), 'invitation.withdrawn', i.email, {}, req.ip);
    return { ok: true };
  });

  app.delete('/api/admin/users/:id', async (req) => {
    const id = uuidParam(req);
    if (id === req.user!.id) throw new HttpError(409, 'You cannot delete your own account');
    const { password } = z.object({ password: z.string().max(200) }).parse(req.body);
    await confirmPassword(req.user!.id, password);
    const u = must(await one(pool, 'DELETE FROM users WHERE id = $1 RETURNING local_part', [id]));
    await audit(pool, actor(req), 'user.deleted', u.local_part, {}, req.ip);
    return { ok: true };
  });
  app.post('/api/admin/users/:id/aliases', async (req) => {
    const b = z.object({ name, bypass: z.boolean().default(false) }).parse(req.body);
    if (await one(pool, 'SELECT 1 FROM users WHERE local_part = $1', [b.name])) throw new HttpError(409, `${b.name} is already a user`);
    await pool.query(
      `INSERT INTO aliases (local_part, user_id, bypass_payment) VALUES ($1,$2,$3) ON CONFLICT (local_part) DO UPDATE SET user_id = $2, bypass_payment = $3`,
      [b.name, uuidParam(req), b.bypass]);
    await audit(pool, actor(req), 'alias.saved', b.name, { bypass: b.bypass }, req.ip);
    return { ok: true };
  });
  app.delete('/api/admin/aliases/:name', async (req) => {
    const n = z.object({ name: z.string().max(64) }).parse(req.params).name;
    if (n === 'postmaster' || n === 'abuse') throw new HttpError(409, `${n}@ is required for every mail domain. Assign it to another user instead`);
    must(await one(pool, 'DELETE FROM aliases WHERE local_part = $1 RETURNING local_part', [n]));
    await audit(pool, actor(req), 'alias.removed', n, {}, req.ip);
    return { ok: true };
  });

  // ---- Whitelist ------------------------------------------------------------------------------------------
  app.get('/api/admin/whitelist', async () => ({
    items: await rows(pool, `SELECT w.*, u.local_part FROM whitelist w LEFT JOIN users u ON u.id = w.user_id ORDER BY w.user_id IS NOT NULL, u.local_part, w.value`),
  }));
  app.post('/api/admin/whitelist', async (req) => {
    const b = whitelistInput.extend({ userId: z.uuid().nullable() }).parse(req.body);
    const result = await tx(async (c) => {
      const r = await addWhitelist(c, b);
      if (r) await audit(c, actor(req), 'whitelist.added', r.entry.value, { scope: b.userId ?? 'global', allowUnauthenticated: b.allowUnauthenticated }, req.ip);
      return r;
    });
    if (!result) throw new HttpError(400, 'Enter an email address or a domain, such as alice@example.com or example.com');
    return result;
  });
  app.delete('/api/admin/whitelist/:id', async (req) => {
    const e = must(await one(pool, 'DELETE FROM whitelist WHERE id = $1 RETURNING value, user_id', [uuidParam(req)]));
    await audit(pool, actor(req), 'whitelist.removed', e.value, { scope: e.user_id ?? 'global' }, req.ip);
    return { ok: true };
  });

  // ---- Messages -------------------------------------------------------------------------------------------
  // Administrators see who wrote to whom and why it is held, but not message bodies.
  app.get('/api/admin/messages', async (req) => {
    const f = pageQuery.parse(req.query);
    const items = await rows(pool,
      `SELECT ${MESSAGE_LIST}, m.auth, m.spam_reasons, m.client_ip, u.local_part,
              (SELECT o.last_error FROM outbox o WHERE o.message_id = m.id AND o.kind IN ('forward','mailbox') ORDER BY o.created_at DESC LIMIT 1) AS delivery_error
         FROM messages m JOIN users u ON u.id = m.user_id
        WHERE m.status = COALESCE($1, m.status) AND ($2 = '%%' OR m.subject ILIKE $2 OR m.from_addr ILIKE $2 OR m.rcpt_addr ILIKE $2 OR m.id::text ILIKE $2)
        ORDER BY m.received_at DESC LIMIT ${PAGE_SIZE + 1} OFFSET $3`, [f.status ?? null, like(f.q), (f.page - 1) * PAGE_SIZE]);
    return { items: items.slice(0, PAGE_SIZE), more: items.length > PAGE_SIZE };
  });
  app.post('/api/admin/messages/:id/release', async (req) => {
    const id = uuidParam(req);
    if (!(await tx((c) => releaseMessage(c, id, 'manual')))) throw new HttpError(409, 'This message cannot be released: it was delivered already or its content is gone');
    await audit(pool, actor(req), 'message.released', id, {}, req.ip);
    return { ok: true };
  });
  app.post('/api/admin/messages/:id/delete', async (req) => {
    const id = uuidParam(req);
    must(await one(pool, `UPDATE messages SET status = 'deleted' WHERE id = $1 AND status <> 'settling' RETURNING id`, [id]));
    await audit(pool, actor(req), 'message.deleted', id, {}, req.ip);
    return { ok: true };
  });
  app.post('/api/admin/messages/bulk', async (req) => {
    const b = z.object({ ids: bulkIds, action: z.enum(['release', 'delete']) }).parse(req.body);
    return tx(async (c) => {
      const changed = await bulkWaiting(c, b.ids, b.action, null);
      for (const id of changed) await audit(c, actor(req), b.action === 'release' ? 'message.released' : 'message.deleted', id, {}, req.ip);
      return { changed: changed.length };
    });
  });
  app.post('/api/admin/messages/:id/retry', async (req) => {
    const id = uuidParam(req);
    await queueDelivery(pool, must(await one(pool,
      `SELECT m.id, u.delivery_mode, u.forward_to, u.local_part FROM messages m JOIN users u ON u.id = m.user_id
        WHERE m.id = $1 AND m.status = 'released' AND EXISTS (SELECT 1 FROM message_raw r WHERE r.message_id = m.id)`, [id]),
      'The content is gone, so this message cannot be delivered again') as any);
    await audit(pool, actor(req), 'message.resent', id, {}, req.ip);
    return { ok: true };
  });

  // ---- Payments -------------------------------------------------------------------------------------------
  app.get('/api/admin/payments', async (req) => {
    const f = z.object({ page: z.coerce.number().int().min(1).max(10_000).default(1), q: z.string().trim().max(200).default('') }).parse(req.query);
    const items = await rows(pool,
      `SELECT p.*, m.subject, m.from_addr, m.rcpt_addr FROM payments p LEFT JOIN messages m ON m.id = p.message_id
        WHERE $1 = '%%' OR p.txid ILIKE $1 OR p.payer ILIKE $1 OR m.from_addr ILIKE $1 OR p.message_id::text ILIKE $1
        ORDER BY p.created_at DESC LIMIT ${PAGE_SIZE + 1} OFFSET $2`, [like(f.q), (f.page - 1) * PAGE_SIZE]);
    return { items: items.slice(0, PAGE_SIZE).map(presentPayment), more: items.length > PAGE_SIZE };
  });

  // ---- Settings and assets --------------------------------------------------------------------------------
  app.get('/api/admin/settings', async () => ({
    settings: await getSettings(pool),
    assets: await rows(pool, 'SELECT * FROM payment_assets ORDER BY network, id'),
  }));
  app.put('/api/admin/settings', async (req) => {
    const b = z.object({ settings: settingsSchema, password: z.string().max(200).optional() }).parse(req.body);
    const before = await getSettings(pool);
    const changed = (Object.keys(b.settings) as (keyof typeof before)[]).filter((k) => before[k] !== b.settings[k]);
    // These decide where the money goes and who says it arrived.
    if (changed.some((k) => ['payToAlgorand', 'payToEvm', 'algorandNetwork', 'facilitatorUrl', 'algodUrl', 'indexerUrl'].includes(k))) {
      if (!b.password) throw new HttpError(428, 'Confirm this change with your password');
      await confirmPassword(req.user!.id, b.password);
    }
    await saveSettings(pool, b.settings);
    await audit(pool, actor(req), 'settings.changed', '', Object.fromEntries(changed.map((k) => [k, { from: before[k], to: b.settings[k] }])), req.ip);
    return { ok: true };
  });
  const assetParams = (a: z.infer<typeof assetInput>) => [a.network, a.assetId, a.symbol, a.decimals, a.enabled, a.priceMode, a.rateSource, a.usdRate, a.fixedAmount, JSON.stringify(a.extra)];
  app.post('/api/admin/assets', async (req) => {
    const a = assetInput.parse(req.body);
    await pool.query(
      `INSERT INTO payment_assets (network, asset_id, symbol, decimals, enabled, price_mode, rate_source, usd_rate, fixed_amount, extra) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, assetParams(a));
    await audit(pool, actor(req), 'asset.added', a.symbol, { ...a }, req.ip);
    return { ok: true };
  });
  app.put('/api/admin/assets/:id', async (req) => {
    const a = assetInput.parse(req.body);
    must(await one(pool,
      `UPDATE payment_assets SET network=$1, asset_id=$2, symbol=$3, decimals=$4, enabled=$5, price_mode=$6, rate_source=$7,
         usd_rate = CASE WHEN $7 = 'coinbase' THEN usd_rate ELSE $8::numeric END, fixed_amount=$9, extra=$10 WHERE id=$11 RETURNING id`,
      [...assetParams(a), idParam.parse(req.params).id]));
    await audit(pool, actor(req), 'asset.updated', a.symbol, { ...a }, req.ip);
    return { ok: true };
  });
  app.delete('/api/admin/assets/:id', async (req) => {
    const a = must(await one(pool, 'DELETE FROM payment_assets WHERE id = $1 RETURNING symbol, network, asset_id', [idParam.parse(req.params).id]));
    await audit(pool, actor(req), 'asset.removed', a.symbol, a, req.ip);
    return { ok: true };
  });
  /** Live check of everything a payment needs, for the settings page. */
  app.get('/api/admin/payment-check', async () => {
    const s = await getSettings(pool);
    const assets = (await rows(pool, 'SELECT symbol, asset_id FROM payment_assets WHERE enabled AND network = $1', [algorandCaip2(s)])) as { symbol: string; asset_id: string }[];
    const problem = (err: unknown) => ({ error: (err as Error).message.slice(0, 300) });
    const [receiver, facilitator] = await Promise.all([
      checkReceiver(s, assets).catch(problem),
      supportedKinds(s).then((r) => ({ ok: r.kinds.some((k) => sameNetwork(k.network, algorandCaip2(s))) })).catch(problem),
    ]);
    return { configured: !!s.payToAlgorand, receiver, facilitator };
  });

  app.get('/api/admin/audit', async (req) => {
    const f = z.object({ page: z.coerce.number().int().min(1).max(10_000).default(1), q: z.string().trim().max(200).default('') }).parse(req.query);
    const items = await rows(pool,
      `SELECT * FROM audit_log WHERE $1 = '%%' OR actor ILIKE $1 OR action ILIKE $1 OR target ILIKE $1 ORDER BY id DESC LIMIT ${PAGE_SIZE + 1} OFFSET $2`,
      [like(f.q), (f.page - 1) * PAGE_SIZE]);
    return { items: items.slice(0, PAGE_SIZE), more: items.length > PAGE_SIZE };
  });
}
