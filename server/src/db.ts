// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import pg from 'pg';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { log } from './log.js';

export const pool = new pg.Pool({ ...config.db, max: 10, statement_timeout: 30_000 });
pool.on('error', (err) => log.error({ err }, 'idle database connection failed'));

export type Queryable = { query: pg.Pool['query'] };
export type Row = Record<string, any>;

export async function rows<T extends Row = Row>(q: Queryable, sql: string, params: unknown[] = []): Promise<T[]> {
  return (await q.query(sql, params)).rows as T[];
}
export async function one<T extends Row = Row>(q: Queryable, sql: string, params: unknown[] = []): Promise<T | undefined> {
  return (await rows<T>(q, sql, params))[0];
}

export async function tx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Applies migrations/*.sql in order, each once. The lock lets api and mailer start together. */
export async function migrate(dir = process.env.MIGRATIONS_DIR ?? 'migrations'): Promise<void> {
  await tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(7305402)');
    await c.query('CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, at timestamptz DEFAULT now())');
    const done = new Set((await rows(c, 'SELECT name FROM migrations')).map((r) => r.name));
    for (const name of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(name)) continue;
      log.info({ name }, 'applying migration');
      await c.query(readFileSync(path.join(dir, name), 'utf8'));
      await c.query('INSERT INTO migrations (name) VALUES ($1)', [name]);
    }
  });
}

export async function waitForDb(): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      if (i >= 30) throw err;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

export async function count(q: Queryable, key: string): Promise<void> {
  await q.query(
    'INSERT INTO counters (key, n) VALUES ($1, 1) ON CONFLICT (day, key) DO UPDATE SET n = counters.n + 1', [key]);
}

export async function audit(
  q: Queryable, actor: string, action: string, target = '', detail: object = {}, ip?: string,
): Promise<void> {
  await q.query('INSERT INTO audit_log (actor, action, target, detail, ip) VALUES ($1,$2,$3,$4,$5)',
    [actor, action, target, JSON.stringify(detail), ip ?? null]);
}
