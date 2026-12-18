// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { one, rows, type Queryable } from './db.js';
import { parseAddress, parseDomain } from './address.js';
import { releaseMessage } from './messages.js';

export interface WhitelistEntry {
  id: string; user_id: string | null; kind: 'address' | 'domain'; value: string;
  include_subdomains: boolean; allow_unauthenticated: boolean;
}

export function parsePattern(input: string): { kind: 'address' | 'domain'; value: string; subdomains: boolean } | null {
  const text = input.trim().toLowerCase();
  const address = parseAddress(text);
  if (address) return { kind: 'address', value: address.address, subdomains: false };
  const domain = parseDomain(text);
  return domain ? { kind: 'domain', value: domain, subdomains: /^\*?\./.test(text) } : null;
}

/**
 * 'match': bypass payment. 'unverified': an entry covers this sender, but SPF/DKIM did not prove that the
 * mail really comes from there. Without this check, anyone could skip payment by forging a whitelisted From.
 */
export async function checkWhitelist(
  q: Queryable, userId: string, fromAddr: string, authOk: boolean,
): Promise<{ result: 'match' | 'unverified' | 'none'; entry?: WhitelistEntry }> {
  const from = parseAddress(fromAddr);
  if (!from) return { result: 'none' };
  const parents = from.domain.split('.').map((_, i, parts) => parts.slice(i).join('.')).slice(1);
  const found = await rows<WhitelistEntry>(q,
    `SELECT * FROM whitelist WHERE (user_id IS NULL OR user_id = $1) AND (
       (kind = 'address' AND value = $2) OR (kind = 'domain' AND value = $3) OR
       (kind = 'domain' AND include_subdomains AND value = ANY($4)))
     ORDER BY allow_unauthenticated DESC`, [userId, from.address, from.domain, parents]);
  const entry = found.find((e) => authOk || e.allow_unauthenticated);
  if (entry) return { result: 'match', entry };
  return found[0] ? { result: 'unverified', entry: found[0] } : { result: 'none' };
}

export async function addWhitelist(
  q: Queryable,
  e: { userId: string | null; pattern: string; subdomains?: boolean; allowUnauthenticated?: boolean; note?: string },
): Promise<{ entry: WhitelistEntry; released: number } | null> {
  const p = parsePattern(e.pattern);
  if (!p) return null;
  const entry = (await one<WhitelistEntry>(q,
    `INSERT INTO whitelist (user_id, kind, value, include_subdomains, allow_unauthenticated, note) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (user_id, kind, value) DO UPDATE SET include_subdomains = $4, allow_unauthenticated = $5, note = $6
     RETURNING *`,
    [e.userId, p.kind, p.value, p.kind === 'domain' && (p.subdomains || !!e.subdomains), !!e.allowUnauthenticated, e.note ?? '']))!;

  // Mail already waiting from this sender goes out too, under the same rules.
  const held = await rows(q,
    `SELECT id, user_id, from_addr, auth_ok FROM messages WHERE status = 'held' AND source = 'smtp'
       AND ($1::uuid IS NULL OR user_id = $1)
       AND (from_addr = $2 OR from_addr LIKE '%@' || $3 OR from_addr LIKE '%.' || $3)`,
    [e.userId, p.value, p.kind === 'domain' ? p.value : '\u0001']);
  let released = 0;
  for (const m of held) {
    if ((await checkWhitelist(q, m.user_id, m.from_addr, m.auth_ok)).result !== 'match') continue;
    if (await releaseMessage(q, m.id, 'whitelist')) released++;
  }
  return { entry, released };
}
