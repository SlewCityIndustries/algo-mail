// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import type { FastifyInstance } from 'fastify';
import sanitizeHtml from 'sanitize-html';
import { z } from 'zod';
import { actor, HttpError, must, requireUser, uuidParam } from './app.js';
import { answerPrompt } from './public.js';
import { audit, one, pool, rows, tx } from '../db.js';
import { parseMail } from '../mime.js';
import { bulkIds, bulkWaiting, releaseMessage } from '../messages.js';
import { addWhitelist, checkWhitelist } from '../whitelist.js';
import algosdk from 'algosdk';
import { confirmPassword } from './auth.js';
import { algorandAssets, formatAtomic } from '../pricing.js';
import { checkReceiver } from '../algorand.js';
import { getSettings, NETWORKS } from '../settings.js';

export const MESSAGE_LIST = `
  m.id, m.source, m.status, m.hold_reason, m.release_reason, m.rcpt_addr, m.from_addr, m.from_name, m.subject, m.size,
  m.auth_ok, m.spam_score, m.price_usd, m.autoreply, m.received_at, m.released_at, m.expires_at, m.read_at,
  (SELECT o.status FROM outbox o WHERE o.message_id = m.id AND o.kind IN ('forward','mailbox') ORDER BY o.created_at DESC LIMIT 1) AS delivery`;

export const pageQuery = z.object({
  status: z.enum(['held', 'settling', 'released', 'blocked', 'expired', 'deleted']).optional(),
  q: z.string().trim().max(200).default(''),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});
export const PAGE_SIZE = 50;
/** For LIKE: a search for "50%" must mean exactly that. */
export const like = (q: string): string => `%${q.replace(/[\\%_]/g, '\\$&')}%`;

export const presentPayment = (p: Record<string, any>) => ({
  id: p.id, messageId: p.message_id, method: p.method, status: p.status, display: `${formatAtomic(p.amount, p.decimals)} ${p.symbol}`,
  amountUsd: p.amount_usd, payer: p.payer, payTo: p.pay_to, txid: p.txid, network: p.network, round: p.confirmed_round, error: p.error,
  at: p.created_at, subject: p.subject, fromAddr: p.from_addr, rcptAddr: p.rcpt_addr, receipt: p.receipt,
  url: Object.values(NETWORKS).filter((n) => p.txid && n.caip2 === p.network).map((n) => n.explorer + p.txid)[0] ?? null,
});

export function safeHtml(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: [...sanitizeHtml.defaults.allowedTags, 'img', 'center', 'font', 'h1', 'h2'],
    allowedAttributes: {
      a: ['href', 'title'], img: ['alt', 'width', 'height'], font: ['color', 'size', 'face'],
      '*': ['align', 'valign', 'bgcolor', 'colspan', 'rowspan', 'cellpadding', 'cellspacing', 'width', 'height', 'border', 'dir', 'style'],
    },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowedStyles: { '*': {
      color: [/^[#\w(),.\s%]+$/], 'background-color': [/^[#\w(),.\s%]+$/], 'text-align': [/^\w+$/], 'font-size': [/^[\d.]+(px|em|rem|%|pt)$/],
      'font-weight': [/^\w+$/], 'font-style': [/^\w+$/], 'text-decoration': [/^[\w\s]+$/], padding: [/^[\d.\spxem%]+$/], margin: [/^[\d.\spxem%auto]+$/],
      border: [/^[#\w(),.\s%]+$/], 'line-height': [/^[\d.]+(px|em|rem|%)?$/], width: [/^[\d.]+(px|em|%)$/], 'max-width': [/^[\d.]+(px|em|%)$/],
    } },
    // Remote images are dropped (no src): loading them would tell the sender when and where mail is read.
    transformTags: { a: sanitizeHtml.simpleTransform('a', { target: '_blank', rel: 'noopener noreferrer nofollow' }) },
    allowedSchemesAppliedToAttributes: ['href', 'src'],
  }).replace(/<a /g, '<a target="_blank" rel="noopener noreferrer nofollow" ');
}

export async function userRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireUser);

  app.get('/api/me/messages', async (req) => {
    const f = pageQuery.parse(req.query);
    const items = await rows(pool,
      `SELECT ${MESSAGE_LIST} FROM messages m WHERE m.user_id = $1 AND m.status = COALESCE($2, m.status) AND m.status NOT IN ('deleted','settling')
         AND ($3 = '%%' OR m.subject ILIKE $3 OR m.from_addr ILIKE $3 OR m.from_name ILIKE $3)
       ORDER BY m.received_at DESC LIMIT ${PAGE_SIZE + 1} OFFSET $4`,
      [req.user!.id, f.status ?? null, like(f.q), (f.page - 1) * PAGE_SIZE]);
    const counts = await one(pool,
      `SELECT count(*) FILTER (WHERE status = 'released' AND read_at IS NULL)::int AS unread, count(*) FILTER (WHERE status = 'held')::int AS held,
              count(*) FILTER (WHERE status = 'blocked')::int AS blocked FROM messages WHERE user_id = $1`, [req.user!.id]);
    return { items: items.slice(0, PAGE_SIZE), more: items.length > PAGE_SIZE, counts };
  });

  app.get('/api/me/messages/:id', async (req) => {
    const m = must(await one(pool,
      `SELECT ${MESSAGE_LIST}, m.auth, m.spam_reasons, r.raw FROM messages m LEFT JOIN message_raw r ON r.message_id = m.id
        WHERE m.id = $1 AND m.user_id = $2 AND m.status NOT IN ('deleted','settling')`, [uuidParam(req), req.user!.id]));
    const { raw, auth: { headers: _h, ...auth } = {} as any, ...rest } = m;
    const payments = (await rows(pool, 'SELECT * FROM payments WHERE message_id = $1 ORDER BY created_at', [m.id])).map(presentPayment);
    // The body stays closed until the message is paid for, whitelisted or released by hand.
    if (m.status !== 'released' || !raw) return { ...rest, auth, payments, body: null };
    await pool.query('UPDATE messages SET read_at = now() WHERE id = $1 AND read_at IS NULL', [m.id]);
    const mail = await parseMail(raw);
    return { ...rest, auth, payments, body: { text: mail.text, html: mail.html ? safeHtml(mail.html) : '', attachments: mail.attachments } };
  });

  /** The original file, for opening in a mail program or reading attachments. */
  app.get('/api/me/messages/:id/raw', async (req, reply) => {
    const m = must(await one(pool,
      `SELECT r.raw FROM messages m JOIN message_raw r ON r.message_id = m.id WHERE m.id = $1 AND m.user_id = $2 AND m.status = 'released'`,
      [uuidParam(req), req.user!.id]));
    return reply.header('Content-Type', 'application/octet-stream').header('Content-Disposition', 'attachment; filename="message.eml"').send(m.raw);
  });

  app.post('/api/me/messages/:id/release', async (req) => {
    const id = uuidParam(req);
    const ok = await tx(async (c) => {
      must(await one(c, `SELECT id FROM messages WHERE id = $1 AND user_id = $2 AND status <> 'settling'`, [id, req.user!.id]));
      const done = await releaseMessage(c, id, 'manual');
      if (done) await audit(c, actor(req), 'message.released', id, {}, req.ip);
      return done;
    });
    if (!ok) throw new HttpError(409, 'This message cannot be released any more');
    return { ok };
  });
  app.post('/api/me/messages/:id/delete', async (req) => {
    const id = uuidParam(req);
    must(await one(pool, `UPDATE messages SET status = 'deleted' WHERE id = $1 AND user_id = $2 AND status <> 'settling' RETURNING id`, [id, req.user!.id]));
    await audit(pool, actor(req), 'message.deleted', id, {}, req.ip);
    return { ok: true };
  });

  /** The same for several messages at once, and whitelisting their senders. */
  app.post('/api/me/messages/bulk', async (req) => {
    const b = z.object({ ids: bulkIds, action: z.enum(['release', 'delete', 'whitelist']) }).parse(req.body);
    return tx(async (c) => {
      if (b.action !== 'whitelist') {
        const changed = await bulkWaiting(c, b.ids, b.action, req.user!.id);
        for (const id of changed) await audit(c, actor(req), b.action === 'release' ? 'message.released' : 'message.deleted', id, {}, req.ip);
        return { changed: changed.length };
      }
      const senders = await rows(c,
        `SELECT DISTINCT from_addr FROM messages WHERE id = ANY($1::uuid[]) AND user_id = $2 AND from_addr <> '' AND status NOT IN ('deleted','settling') ORDER BY from_addr`,
        [b.ids, req.user!.id]);
      let changed = 0, released = 0;
      for (const { from_addr: pattern } of senders) {
        // An entry that is there already keeps its note and options.
        if ((await checkWhitelist(c, req.user!.id, pattern, true)).result !== 'none') continue;
        const r = await addWhitelist(c, { userId: req.user!.id, pattern });
        if (!r) continue;
        changed++; released += r.released;
        await audit(c, actor(req), 'whitelist.added', r.entry.value, { scope: 'own' }, req.ip);
      }
      return { changed, released };
    });
  });

  app.get('/api/me/whitelist', async (req) => ({
    items: await rows(pool, 'SELECT * FROM whitelist WHERE user_id = $1 ORDER BY value', [req.user!.id]),
    global: await rows(pool, 'SELECT id, kind, value, include_subdomains FROM whitelist WHERE user_id IS NULL ORDER BY value'),
  }));
  app.post('/api/me/whitelist', async (req) => {
    const b = whitelistInput.parse(req.body);
    const result = await tx(async (c) => {
      const r = await addWhitelist(c, { userId: req.user!.id, ...b });
      if (r) await audit(c, actor(req), 'whitelist.added', r.entry.value, { scope: 'own' }, req.ip);
      return r;
    });
    if (!result) throw new HttpError(400, 'Enter an email address or a domain, such as alice@example.com or example.com');
    return result;
  });
  app.delete('/api/me/whitelist/:id', async (req) => {
    const e = must(await one(pool, 'DELETE FROM whitelist WHERE id = $1 AND user_id = $2 RETURNING value', [uuidParam(req), req.user!.id]));
    await audit(pool, actor(req), 'whitelist.removed', e.value, { scope: 'own' }, req.ip);
    return { ok: true };
  });

  app.get('/api/me/prompts', async (req) => ({
    items: await rows(pool, 'SELECT id, from_addr FROM whitelist_prompts WHERE user_id = $1 AND answer IS NULL ORDER BY created_at', [req.user!.id]),
  }));
  app.post('/api/me/prompts/:id', async (req) => {
    const { answer } = z.object({ answer: z.enum(['yes', 'no']) }).parse(req.body);
    const p = must(await one(pool, 'SELECT * FROM whitelist_prompts WHERE id = $1 AND user_id = $2', [uuidParam(req), req.user!.id]));
    await answerPrompt(p, answer, actor(req), req.ip);
    return { ok: true };
  });

  app.get('/api/me/payments', async (req) => ({
    items: (await rows(pool,
      `SELECT p.*, m.subject, m.from_addr, m.rcpt_addr FROM payments p JOIN messages m ON m.id = p.message_id
        WHERE m.user_id = $1 AND p.status = 'confirmed' ORDER BY p.created_at DESC LIMIT 200`, [req.user!.id])).map(presentPayment),
  }));

  // ---- Own price and receiving account ------------------------------------------------------------------------
  app.get('/api/me/payment-settings', async (req) => {
    const s = await getSettings(pool);
    const u = (await one(pool, 'SELECT price_usd::float, require_payment, pay_to_algorand, pay_assets FROM users WHERE id = $1', [req.user!.id]))!;
    const assets = await algorandAssets(pool, s);
    return {
      allowed: s.userPayments, globalPriceUsd: s.priceUsd, minUsd: s.userPriceMinUsd, maxUsd: s.userPriceMaxUsd, network: s.algorandNetwork,
      priceUsd: u.price_usd, requirePayment: u.require_payment, payToAlgorand: u.pay_to_algorand ?? '',
      assets: assets.map((a) => ({ symbol: a.symbol, assetId: a.asset_id, ready: (u.pay_assets as string[]).includes(a.asset_id) })),
    };
  });
  app.put('/api/me/payment-settings', { config: { rateLimit: { max: 20, timeWindow: '15 minutes' } } }, async (req) => {
    const s = await getSettings(pool);
    if (!s.userPayments) throw new HttpError(403, 'Your administrator sets prices and payment addresses on this server');
    const b = z.object({
      priceUsd: z.number().nullable(),
      payToAlgorand: z.string().trim().max(64).refine((a) => a === '' || algosdk.isValidAddress(a), 'is not a valid Algorand address'),
      password: z.string().max(200).optional(),
    }).parse(req.body);
    if (b.priceUsd !== null && !(b.priceUsd >= s.userPriceMinUsd && b.priceUsd <= s.userPriceMaxUsd)) {
      throw new HttpError(400, `The price must be between $${s.userPriceMinUsd} and $${s.userPriceMaxUsd}`);
    }
    const u = (await one(pool, 'SELECT pay_to_algorand, pay_assets FROM users WHERE id = $1', [req.user!.id]))!;
    const address = b.payToAlgorand || null;
    if (address !== u.pay_to_algorand) {
      // Where the money goes: an open browser alone must not be enough to change it.
      if (!b.password) throw new HttpError(428, 'Confirm the new payment address with your password');
      await confirmPassword(req.user!.id, b.password);
    }
    // Every save checks the account again, so saving after an opt-in picks it up at once.
    let ready: string[] = [];
    if (address) {
      let check;
      try { check = await checkReceiver(s, await algorandAssets(pool, s), address); } catch (err) {
        req.log.warn({ err }, 'checking a payment account failed');
        throw new HttpError(503, 'The Algorand network cannot be reached right now. Try again in a minute');
      }
      ready = check.filter((r) => r.ready).map((r) => r.assetId);
      // Without a single usable asset, senders would get no payment link at all.
      if (!ready.length) throw new HttpError(400, `This account cannot receive any of the accepted payments yet: ${check.map((r) => r.problem).join('; ')}`);
    }
    await pool.query('UPDATE users SET price_usd = $2, pay_to_algorand = $3, pay_assets = $4 WHERE id = $1', [req.user!.id, b.priceUsd, address, ready]);
    await audit(pool, req.user!.local_part, 'user.payment_settings', req.user!.local_part,
      { priceUsd: b.priceUsd, payToAlgorand: address, from: u.pay_to_algorand, ready }, req.ip);
    return { ok: true, ready };
  });

  app.put('/api/me/profile', async (req) => {
    const b = z.object({ displayName: z.string().trim().max(100) }).parse(req.body);
    await pool.query('UPDATE users SET display_name = $2 WHERE id = $1', [req.user!.id, b.displayName]);
    return { ok: true };
  });
  /** Reminders about held mail (reminders.ts): the days between them (null: never), and the hour in the user's time zone (null: any). */
  app.put('/api/me/held-reminder', async (req) => {
    const b = z.object({
      days: z.number().int().min(1).max(30).nullable(), hour: z.number().int().min(0).max(23).nullable().default(null), timeZone: z.string().max(64).nullable().default(null),
    }).parse(req.body);
    // The database does the reckoning, so it must know the zone.
    if (b.hour !== null && !(await one(pool, 'SELECT 1 FROM pg_timezone_names WHERE name = $1', [b.timeZone]))) {
      throw new HttpError(400, 'This time zone is not known here');
    }
    await pool.query('UPDATE users SET held_reminder_days = $2, held_reminder_hour = $3, held_reminder_tz = $4 WHERE id = $1',
      [req.user!.id, b.days, b.hour, b.hour === null ? null : b.timeZone]);
    return { ok: true };
  });
}

export const whitelistInput = z.object({
  pattern: z.string().trim().min(3).max(254), subdomains: z.boolean().default(false),
  allowUnauthenticated: z.boolean().default(false), note: z.string().trim().max(200).default(''),
});
