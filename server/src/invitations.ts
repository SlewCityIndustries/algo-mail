// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { config } from './config.js';
import { one, type Queryable } from './db.js';
import { randomToken, sha256 } from './crypto.js';
import { RESERVED, USER_NAME } from './address.js';

export const INVITATION_DAYS = 14;

/**
 * Names that people would take for the operator's own. Admins can still give them out, by keeping one for an invitation
 * or creating the user directly; people choosing for themselves cannot.
 */
const ROLE_NAMES = new Set(['postmaster', 'abuse', 'dmarc', 'hostmaster', 'webmaster', 'admin', 'administrator', 'root', 'security',
  'support', 'help', 'info', 'billing', 'mail', 'www', 'team', 'staff', 'official', 'algomail']);

/** A pending invitation still works: not used, not withdrawn, not expired. */
const PENDING = 'used_at IS NULL AND withdrawn_at IS NULL AND expires_at > now()';

/** Why this address cannot be had, or null when it is free. `except` is the invitation asking, whose own kept name is fine. */
export async function nameProblem(q: Queryable, name: string, o: { except?: string; selfChosen?: boolean } = {}): Promise<string | null> {
  if (!USER_NAME.test(name)) return 'Use letters, digits, dots, dashes and underscores, starting and ending with a letter or digit';
  if (RESERVED.has(name) || (o.selfChosen && ROLE_NAMES.has(name))) return 'This address is reserved';
  if (await one(q, 'SELECT 1 FROM users WHERE local_part = $1 UNION ALL SELECT 1 FROM aliases WHERE local_part = $1', [name])) return 'This address is taken';
  if (await one(q, `SELECT 1 FROM invitations WHERE local_part = $1 AND ${PENDING} AND id IS DISTINCT FROM $2`, [name, o.except ?? null])) {
    return 'This address is kept for somebody else';
  }
  return null;
}

/**
 * Gives the invitation a new link and emails it. Any older link of the same invitation stops working, because only the
 * hash of the newest token is stored.
 */
export async function sendInvitation(q: Queryable, id: string, inviter: { local_part: string; display_name: string }): Promise<string> {
  const token = randomToken();
  const inv = (await one(q,
    `UPDATE invitations SET token_hash = $2, expires_at = now() + make_interval(days => $3), withdrawn_at = NULL
      WHERE id = $1 RETURNING email, local_part, message`, [id, sha256(token), INVITATION_DAYS]))!;
  const link = `${config.publicUrl}/join/${token}`;
  await q.query(`INSERT INTO outbox (kind, rcpt, data) VALUES ('invitation', $1, $2)`, [inv.email, JSON.stringify({
    link, localPart: inv.local_part, message: inv.message, days: INVITATION_DAYS,
    inviterName: inviter.display_name, inviterAddress: `${inviter.local_part}@${config.domain}`,
  })]);
  return link;
}

/** The invitation behind a link, if it can still be used. `lock` holds it for the rest of the transaction. */
export const pendingInvitation = (q: Queryable, token: string, lock = false) => one(q,
  `SELECT i.*, u.local_part AS inviter_local_part, u.display_name AS inviter_name
     FROM invitations i LEFT JOIN users u ON u.id = i.invited_by
    WHERE i.token_hash = $1 AND i.used_at IS NULL AND i.withdrawn_at IS NULL AND i.expires_at > now()${lock ? ' FOR UPDATE OF i' : ''}`,
  [sha256(token)]);
