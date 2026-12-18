// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.
//
// The mobile app registers the phone here for new-mail notifications. It calls these from inside the portal page,
// so the request carries the user's session like any other portal request.

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireUser } from './app.js';
import { pool, rows } from '../db.js';
import { pushAvailability } from '../push.js';

/** Most phones one user can register; the oldest is dropped to make room. */
const MAX_DEVICES = 20;

const device = z.object({
  platform: z.enum(['ios', 'android']),
  token: z.string().regex(/^[A-Za-z0-9_:.\-]{20,4096}$/, 'is not a push token'),
  name: z.string().trim().max(100).default(''),
});

export async function pushRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireUser);

  app.get('/api/me/push', async (req) => ({
    available: await pushAvailability(),
    devices: await rows(pool,
      'SELECT id, platform, name, created_at, last_sent_at, last_error FROM push_devices WHERE user_id = $1 ORDER BY created_at',
      [req.user!.id]),
  }));

  app.post('/api/me/push/devices', { config: { rateLimit: { max: 30, timeWindow: '1 hour' } } }, async (req) => {
    const b = device.parse(req.body);
    // A token belongs to one app install. If somebody else signed in on that phone before, it is theirs now.
    await pool.query(
      `INSERT INTO push_devices (user_id, platform, token, name) VALUES ($1, $2, $3, $4)
       ON CONFLICT (token) DO UPDATE SET user_id = $1, platform = $2, name = $4, last_seen_at = now(), last_error = NULL`,
      [req.user!.id, b.platform, b.token, b.name]);
    await pool.query(
      `DELETE FROM push_devices WHERE user_id = $1 AND id NOT IN (
         SELECT id FROM push_devices WHERE user_id = $1 ORDER BY last_seen_at DESC LIMIT ${MAX_DEVICES})`, [req.user!.id]);
    return { ok: true, available: await pushAvailability() };
  });

  app.post('/api/me/push/devices/remove', async (req) => {
    const b = z.object({ token: z.string().max(4096).optional(), id: z.uuid().optional() }).parse(req.body);
    await pool.query('DELETE FROM push_devices WHERE user_id = $1 AND (token = $2 OR id = $3)', [req.user!.id, b.token ?? null, b.id ?? null]);
    return { ok: true };
  });
}
