// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { argon2, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';

export const sha256 = (data: string | Buffer): Buffer => createHash('sha256').update(data).digest();
export const randomToken = (): string => randomBytes(32).toString('base64url');

const mac = (purpose: string, id: string): Buffer =>
  createHmac('sha256', config.appSecret).update(`${purpose}:${id}`).digest();

const safeEqual = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);

/** A link token: the row's uuid plus an HMAC. Nothing secret has to be stored, and ids seen on chain are useless. */
export function signId(purpose: 'pay' | 'whitelist' | 'ref', id: string): string {
  const raw = Buffer.from(id.replaceAll('-', ''), 'hex');
  return Buffer.concat([raw, mac(purpose, id).subarray(0, 18)]).toString('base64url');
}
export function readSignedId(purpose: 'pay' | 'whitelist' | 'ref', token: string): string | null {
  const buf = Buffer.from(token, 'base64url');
  if (buf.length !== 34) return null;
  const id = hexToUuid(buf.subarray(0, 16).toString('hex'));
  return safeEqual(buf.subarray(16), mac(purpose, id).subarray(0, 18)) ? id : null;
}

/** Envelope sender of a forwarded message, so that a bounce can be traced to it. Hex: mail systems may change case. */
export const bounceAddress = (outboxId: string): string =>
  `bounce+${outboxId.replaceAll('-', '')}${mac('bounce', outboxId).toString('hex').slice(0, 16)}@${config.domain}`;
export function readBounceAddress(localPart: string): string | null {
  const m = /^bounce\+([0-9a-f]{32})([0-9a-f]{16})$/.exec(localPart.toLowerCase());
  if (!m) return null;
  const id = hexToUuid(m[1]!);
  return safeEqual(Buffer.from(m[2]!), Buffer.from(mac('bounce', id).toString('hex').slice(0, 16))) ? id : null;
}
const hexToUuid = (h: string): string => h.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

/**
 * Argon2id in the standard text format, which Dovecot reads as well: the same password opens the portal, the
 * webmail and mail programs. libsodium, which Dovecot uses, needs p=1, a 16 byte salt and a 32 byte key.
 */
const COST = { memory: 19456, passes: 2, parallelism: 1 };
const derive = (password: string, nonce: Buffer): Promise<Buffer> =>
  new Promise((ok, fail) => argon2('argon2id', { message: password, nonce, tagLength: 32, ...COST }, (err, key) => (err ? fail(err) : ok(key))));
const b64 = (b: Buffer): string => b.toString('base64').replace(/=+$/, '');

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `$argon2id$v=19$m=${COST.memory},t=${COST.passes},p=${COST.parallelism}$${b64(salt)}$${b64(await derive(password, salt))}`;
}
const DUMMY = `$argon2id$v=19$$${b64(Buffer.alloc(16))}$${b64(Buffer.alloc(32))}`;
/** Does the same work for unknown accounts, so that response time does not reveal which exist. */
export async function checkPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const known = stored?.startsWith('$argon2id$');   // anything else is a password from before version 2
  const [, , , , salt, key] = (known ? stored! : DUMMY).split('$');
  const same = safeEqual(await derive(password, Buffer.from(salt!, 'base64')), Buffer.from(key!, 'base64'));
  return same && !!known;
}
