// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { endSession, HttpError, must, requireUser, startSession } from './app.js';
import { config } from '../config.js';
import { audit, one, pool, tx } from '../db.js';
import { checkPassword, hashPassword, sha256 } from '../crypto.js';
import { parseAddress } from '../address.js';
import { nameProblem, pendingInvitation } from '../invitations.js';

const password = z.string().min(12, 'must have at least 12 characters').max(200);
const accountKey = (login: unknown): string => {
  const text = String(login ?? '').trim().toLowerCase();
  return (parseAddress(text)?.local ?? text).slice(0, 64);
};

export async function authRoutes(app: FastifyInstance): Promise<void> {
  // Two limits: per address against one attacker, and per account against a distributed one.
  const perAccount = app.createRateLimit({ max: 20, timeWindow: '15 minutes', keyGenerator: (req) => `login:${accountKey((req.body as any)?.login)}` });

  app.post('/api/auth/login', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (req, reply) => {
    const b = z.object({ login: z.string().max(254), password: z.string().max(200) }).parse(req.body);
    const limited = await perAccount(req);
    if (!limited.isAllowed && limited.isExceeded) throw new HttpError(429, 'Too many attempts for this account. Try again in 15 minutes');
    const user = await one(pool, 'SELECT * FROM users WHERE local_part = $1 AND active', [accountKey(b.login)]);
    if (!(await checkPassword(b.password, user?.password_hash)) || !user) {
      await audit(pool, accountKey(b.login), 'login.failed', '', {}, req.ip);
      throw new HttpError(401, 'Wrong address or password');
    }
    await startSession(req, reply, user.id);
    await audit(pool, user.local_part, 'login', '', {}, req.ip);
    return { ok: true };
  });

  app.post('/api/auth/logout', async (req, reply) => { await endSession(req, reply); return { ok: true }; });

  app.get('/api/auth/me', async (req) => ({
    user: req.user && {
      address: `${req.user.local_part}@${config.domain}`, displayName: req.user.display_name, role: req.user.role,
      deliveryMode: req.user.delivery_mode, canSend: req.user.can_send, forwardTo: req.user.forward_to,
      heldReminderDays: req.user.held_reminder_days, heldReminderHour: req.user.held_reminder_hour, heldReminderTimeZone: req.user.held_reminder_tz,
    },
    webmailUrl: config.webmailUrl, mailHost: config.mxHost,
  }));

  const invite = async (token: string) => must(await one(pool,
    `SELECT i.*, u.local_part FROM invites i JOIN users u ON u.id = i.user_id WHERE i.token_hash = $1 AND i.expires_at > now() AND u.active`,
    [sha256(token)]), 'This link has expired or was already used. Ask your administrator for a new one');
  const tokenParam = z.object({ token: z.string().max(100) });

  app.get('/api/auth/setup/:token', async (req) =>
    ({ address: `${(await invite(tokenParam.parse(req.params).token)).local_part}@${config.domain}` }));
  app.post('/api/auth/setup/:token', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (req, reply) => {
    const i = await invite(tokenParam.parse(req.params).token);
    const hash = await hashPassword(z.object({ password }).parse(req.body).password);
    await tx(async (c) => {
      must(await one(c, 'DELETE FROM invites WHERE token_hash = $1 RETURNING user_id', [i.token_hash]), 'This link was already used');
      await c.query('DELETE FROM invites WHERE user_id = $1', [i.user_id]);
      await c.query('DELETE FROM sessions WHERE user_id = $1', [i.user_id]);
      await c.query('UPDATE users SET password_hash = $2 WHERE id = $1', [i.user_id, hash]);
      await audit(c, i.local_part, 'password.set', '', {}, req.ip);
    });
    await startSession(req, reply, i.user_id);
    return { ok: true };
  });

  // ---- Invitations: the person picks an address and a password ---------------------------------------------
  const gone = 'This invitation has expired, was withdrawn or was already used. Ask the person who invited you for a new one';
  const joinToken = (req: { params: unknown }) => z.object({ token: z.string().max(100) }).parse(req.params).token;
  app.get('/api/auth/join/:token', async (req) => {
    const i = must(await pendingInvitation(pool, joinToken(req)), gone);
    return {
      email: i.email, localPart: i.local_part, domain: config.domain, message: i.message,
      inviter: i.inviter_local_part ? i.inviter_name || `${i.inviter_local_part}@${config.domain}` : null,
    };
  });
  app.get('/api/auth/join/:token/name', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const i = must(await pendingInvitation(pool, joinToken(req)), gone);
    const name = z.object({ name: z.string().trim().toLowerCase().max(64) }).parse(req.query).name;
    return { problem: await nameProblem(pool, name, { except: i.id, selfChosen: true }) };
  });
  app.post('/api/auth/join/:token', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (req, reply) => {
    const b = z.object({
      name: z.string().trim().toLowerCase().max(64).default(''), displayName: z.string().trim().max(100).default(''), password,
    }).parse(req.body);
    const hash = await hashPassword(b.password);
    const user = await tx(async (c) => {
      const i = must(await pendingInvitation(c, joinToken(req), true), gone);
      const name = i.local_part ?? b.name;
      // A name kept by the administrator may be one that people cannot choose themselves.
      const problem = await nameProblem(c, name, { except: i.id, selfChosen: !i.local_part });
      if (problem) throw new HttpError(409, i.local_part ? `${problem}. Ask the person who invited you` : problem);
      const u = (await one(c, `INSERT INTO users (local_part, display_name, password_hash) VALUES ($1,$2,$3) RETURNING id, local_part`,
        [name, b.displayName, hash]))!;
      await c.query('UPDATE invitations SET used_at = now(), user_id = $2 WHERE id = $1', [i.id, u.id]);
      await audit(c, name, 'invitation.accepted', i.email, {}, req.ip);
      return u;
    }).catch((e) => {
      // Two people choosing the same name at the same moment: the database decides.
      if ((e as { code?: string }).code === '23505') throw new HttpError(409, 'This address is taken');
      throw e;
    });
    await startSession(req, reply, user.id);
    return { address: `${user.local_part}@${config.domain}` };
  });

  app.post('/api/auth/password', { preHandler: requireUser, config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (req, reply) => {
    const b = z.object({ current: z.string().max(200), password }).parse(req.body);
    await confirmPassword(req.user!.id, b.current);
    await pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [req.user!.id, await hashPassword(b.password)]);
    await pool.query('DELETE FROM sessions WHERE user_id = $1', [req.user!.id]);
    await startSession(req, reply, req.user!.id);
    await audit(pool, req.user!.local_part, 'password.changed', '', {}, req.ip);
    return { ok: true };
  });
}

/** Asked again before changes that move money or credentials, so an open browser is not enough. */
export async function confirmPassword(userId: string, given: string): Promise<void> {
  const user = await one(pool, 'SELECT password_hash FROM users WHERE id = $1', [userId]);
  if (!(await checkPassword(given, user?.password_hash))) throw new HttpError(403, 'The password is not correct');
}
