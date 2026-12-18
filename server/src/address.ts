// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { domainToASCII } from 'node:url';

export interface ParsedAddress { address: string; local: string; domain: string }

const LOCAL = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;

/** Strict addr-spec check. Anything that could smuggle headers or extra recipients is refused. */
export function parseAddress(input: string): ParsedAddress | null {
  const text = input.trim().toLowerCase();
  const at = text.lastIndexOf('@');
  if (at < 1 || text.length > 254) return null;
  const local = text.slice(0, at);
  const domain = domainToASCII(text.slice(at + 1));
  if (local.length > 64 || !LOCAL.test(local) || !DOMAIN.test(domain)) return null;
  return { address: `${local}@${domain}`, local, domain };
}
export function parseDomain(input: string): string | null {
  const domain = domainToASCII(input.trim().toLowerCase().replace(/^\*?[@.]/, ''));
  return DOMAIN.test(domain) ? domain : null;
}

/** Names the system uses itself; no user or alias may take them. */
export const RESERVED = new Set(['bounce', 'send', 'relay', 'payments', 'noreply', 'no-reply', 'mailer-daemon']);
export const USER_NAME = /^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/;
