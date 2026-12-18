// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { config } from './config.js';
import { one, type Queryable } from './db.js';
import { randomToken, sha256 } from './crypto.js';

/** A one-time link to set a password. Older links of the same user stop working. */
export async function createInvite(q: Queryable, userId: string): Promise<string> {
  const token = randomToken();
  await q.query('DELETE FROM invites WHERE user_id = $1', [userId]);
  await q.query(`INSERT INTO invites (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '3 days')`, [sha256(token), userId]);
  return `${config.publicUrl}/setup/${token}`;
}

/** postmaster@ and abuse@ are required for every mail domain, and must not ask for money. */
export async function ensureRoleAliases(q: Queryable, adminId: string): Promise<void> {
  for (const name of ['postmaster', 'abuse', 'dmarc']) {
    if (await one(q, 'SELECT 1 FROM users WHERE local_part = $1', [name])) continue;
    await q.query('INSERT INTO aliases (local_part, user_id, bypass_payment) VALUES ($1, $2, true) ON CONFLICT DO NOTHING', [name, adminId]);
  }
}
