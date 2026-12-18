// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { pool, rows } from './db.js';
import { checkReceiver } from './algorand.js';
import { algorandAssets } from './pricing.js';
import { getSettings } from './settings.js';
import { log } from './log.js';

/**
 * Checks again which assets users' own accounts can receive, so an opt-in made later is picked up, and an account
 * that can no longer receive an asset stops being offered it. A failing node changes nothing.
 */
export async function recheckUserReceivers(): Promise<void> {
  const s = await getSettings(pool);
  if (!s.userPayments) return;
  const assets = await algorandAssets(pool, s);
  for (const u of await rows(pool, 'SELECT id, pay_to_algorand, pay_assets FROM users WHERE pay_to_algorand IS NOT NULL')) {
    try {
      const ready = (await checkReceiver(s, assets, u.pay_to_algorand)).filter((r) => r.ready).map((r) => r.assetId);
      if (ready.join() !== (u.pay_assets as string[]).join()) {
        await pool.query('UPDATE users SET pay_assets = $2 WHERE id = $1', [u.id, ready]);
        log.info({ user: u.id, ready }, 'payment assets of a user account changed');
      }
    } catch (err) {
      log.warn({ err, user: u.id }, 'could not check a user payment account');
    }
  }
}
