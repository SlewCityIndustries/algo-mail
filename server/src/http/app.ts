// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { z, ZodError } from 'zod';
import { one, pool, type Row } from '../db.js';
import { randomToken, sha256 } from '../crypto.js';
import { log } from '../log.js';
import { publicRoutes } from './public.js';
import { authRoutes } from './auth.js';
import { userRoutes } from './user.js';
import { adminRoutes } from './admin.js';
import { pushRoutes } from './push.js';

export class HttpError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}
export const must = <T>(value: T | null | undefined | false, message = 'Not found'): T => {
  if (value === null || value === undefined || value === false) throw new HttpError(404, message);
  return value;
};
export const uuidParam = (req: FastifyRequest): string => z.object({ id: z.uuid() }).parse(req.params).id;

export interface SessionUser { id: string; local_part: string; display_name: string; role: 'user' | 'admin'; delivery_mode: string; can_send: boolean; forward_to: string | null; held_reminder_days: number | null; held_reminder_hour: number | null; held_reminder_tz: string | null }
declare module 'fastify' {
  interface FastifyRequest { user: SessionUser | null }
}

// The __Host- prefix makes browsers refuse the cookie unless it is Secure and bound to this exact host.
const COOKIE = '__Host-session';
const SESSION_DAYS = 14;

export async function startSession(req: FastifyRequest, reply: FastifyReply, userId: string): Promise<void> {
  const token = randomToken();
  await pool.query(
    `INSERT INTO sessions (token_hash, user_id, ip, user_agent, expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(days => $5))`,
    [sha256(token), userId, req.ip, (req.headers['user-agent'] ?? '').slice(0, 300), SESSION_DAYS]);
  reply.setCookie(COOKIE, token, { path: '/', httpOnly: true, secure: true, sameSite: 'strict', maxAge: SESSION_DAYS * 86400 });
}
export async function endSession(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const token = req.cookies[COOKIE];
  if (token) await pool.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
  reply.clearCookie(COOKIE, { path: '/', secure: true });
}

export const requireUser = async (req: FastifyRequest): Promise<void> => {
  if (!req.user) throw new HttpError(401, 'Sign in first');
};
export const requireAdmin = async (req: FastifyRequest): Promise<void> => {
  if (!req.user) throw new HttpError(401, 'Sign in first');
  if (req.user.role !== 'admin') throw new HttpError(403, 'Only administrators can do this');
};
export const actor = (req: FastifyRequest): string => req.user?.local_part ?? 'anonymous';

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: log as any,
    logController: new LogController({ disableRequestLogging: true }),
    // Only the web container can reach this port, and it passes on the address the edge proxy determined.
    trustProxy: true,
    bodyLimit: 1_800_000,
  });
  await app.register(cookie);
  await app.register(rateLimit, { global: true, max: 300, timeWindow: '1 minute' });
  app.decorateRequest('user', null);

  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const origin = req.headers.origin;
    // CSRF, on top of SameSite=Strict: a browser request that changes something must come from our own pages.
    if (origin && !['GET', 'HEAD'].includes(req.method) && !req.url.startsWith('/api/x402/')) {
      let host = '';
      try { host = new URL(origin).host; } catch { /* an unreadable origin stays refused */ }
      if (host !== req.headers.host) throw new HttpError(403, 'Request from another site refused');
    }
    const token = req.cookies[COOKIE];
    if (token) {
      req.user = (await one(pool,
        `SELECT u.id, u.local_part, u.display_name, u.role, u.delivery_mode, u.can_send, u.forward_to, u.held_reminder_days, u.held_reminder_hour, u.held_reminder_tz
           FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active`, [sha256(token)]) as Row as SessionUser | undefined) ?? null;
    }
  });

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, req, reply) => {
    if (err instanceof ZodError) {
      const issue = err.issues[0];
      const field = issue?.path.join('.') ?? '';
      return reply.code(400).send({ error: 'invalid_input', field, message: `${field ? `${field}: ` : ''}${issue?.message ?? 'Invalid input'}` });
    }
    if (err.code === '23505') return reply.code(409).send({ error: 'conflict', message: 'That already exists' });
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err, url: req.url }, 'request failed');
    return reply.code(status).send({ error: 'error', message: status === 500 ? 'Something went wrong on our side' : err.message });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'not_found', message: 'Not found' }));

  app.get('/api/health', async () => { await pool.query('SELECT 1'); return { ok: true }; });
  await app.register(publicRoutes);
  await app.register(authRoutes);
  await app.register(userRoutes);
  await app.register(adminRoutes);
  await app.register(pushRoutes);
  return app;
}
